import { useSyncExternalStore } from "react";

export type TabKey = "messages" | "contacts" | "moments" | "me";

export interface TabDef {
  key: TabKey;
  path: string;
  label: string;
  icon: string;
}

export const TABS: readonly TabDef[] = [
  { key: "messages", path: "/messages", label: "消息", icon: "message-circle" },
  { key: "contacts", path: "/contacts", label: "通讯录", icon: "users" },
  { key: "moments", path: "/moments", label: "动态", icon: "image" },
  { key: "me", path: "/me", label: "我的", icon: "user" },
] as const;

export interface SecondaryDef {
  path: string;
  pageId: string;
  title: string;
  parentTab: TabKey;
}

/** 二级页占位路由（对应 S2 页面地图 P05–P15），M0 只做路由与返回行为。 */
export const SECONDARY_ROUTES: readonly SecondaryDef[] = [
  { path: "/chat", pageId: "P05", title: "聊天", parentTab: "messages" },
  { path: "/friend", pageId: "P06", title: "朋友详情", parentTab: "contacts" },
  { path: "/friend-edit", pageId: "P07", title: "编辑朋友", parentTab: "contacts" },
  { path: "/friend-new", pageId: "P08", title: "新建朋友", parentTab: "contacts" },
  { path: "/moment", pageId: "P09", title: "动态详情 / 发布", parentTab: "moments" },
  { path: "/appearance", pageId: "P10", title: "主题外观", parentTab: "me" },
  { path: "/plugins", pageId: "P11", title: "插件中心", parentTab: "me" },
  { path: "/model-service", pageId: "P12", title: "模型服务", parentTab: "me" },
  { path: "/backup", pageId: "P13", title: "数据备份", parentTab: "me" },
  { path: "/settings", pageId: "P14", title: "设置", parentTab: "me" },
  { path: "/about", pageId: "P15", title: "关于", parentTab: "me" },
] as const;

export type Route =
  | { kind: "tab"; tab: TabKey }
  | { kind: "secondary"; path: string; pageId: string; title: string; parentTab: TabKey };

export interface NavState {
  route: Route;
  activeTab: TabKey;
}

export const HOME_PATH = "/messages";

const TAB_BY_PATH = new Map(TABS.map((t) => [t.path, t] as const));
const SECONDARY_BY_PATH = new Map(SECONDARY_ROUTES.map((r) => [r.path, r] as const));

function cleanPath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export function matchRoute(pathname: string): Route | null {
  const path = cleanPath(pathname);
  const tab = TAB_BY_PATH.get(path);
  if (tab) return { kind: "tab", tab: tab.key };
  const sec = SECONDARY_BY_PATH.get(path);
  if (sec) {
    return {
      kind: "secondary",
      path: sec.path,
      pageId: sec.pageId,
      title: sec.title,
      parentTab: sec.parentTab,
    };
  }
  return null;
}

export function pathForTab(tab: TabKey): string {
  return TABS.find((t) => t.key === tab)?.path ?? HOME_PATH;
}

let state: NavState = {
  route: { kind: "tab", tab: "messages" },
  activeTab: "messages",
};
const listeners = new Set<() => void>();
let inited = false;
let popHandler: (() => void) | null = null;

function emit(next: NavState) {
  state = next;
  listeners.forEach((l) => l());
}

function depthOf(value: unknown): number {
  if (value && typeof value === "object" && "depth" in value) {
    const d = (value as { depth?: unknown }).depth;
    if (typeof d === "number") return d;
  }
  return 0;
}

function syncFromLocation() {
  const route = matchRoute(window.location.pathname);
  if (!route) {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", HOME_PATH);
    emit({ route: { kind: "tab", tab: "messages" }, activeTab: "messages" });
    return;
  }
  if (route.kind === "tab") {
    emit({ route, activeTab: route.tab });
  } else {
    emit({ route, activeTab: state.activeTab });
  }
}

/** 启动路由：把 History 栈整理成「一级页哨兵 → 二级页」结构，保证系统返回键不直接退出。 */
export function initRouter(): void {
  if (inited) return;
  inited = true;
  const raw = window.location.pathname;
  const route = matchRoute(raw);
  if (!route) {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", HOME_PATH);
    emit({ route: { kind: "tab", tab: "messages" }, activeTab: "messages" });
  } else if (route.kind === "tab") {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", routePathForTab(route.tab));
    emit({ route, activeTab: route.tab });
  } else {
    window.history.replaceState({ xuyu: true, depth: 0, sentinel: true }, "", HOME_PATH);
    window.history.pushState({ xuyu: true, depth: 1 }, "", route.path);
    emit({ route, activeTab: route.parentTab });
  }
  popHandler = syncFromLocation;
  window.addEventListener("popstate", popHandler);
}

function routePathForTab(tab: TabKey): string {
  return pathForTab(tab);
}

/** 前往某个路由：一级 Tab 用 replaceState（不堆栈），二级页 pushState（可返回）。 */
export function navigate(path: string): void {
  const route = matchRoute(path);
  if (!route) return;
  const depth = depthOf(window.history.state);
  if (route.kind === "tab") {
    window.history.replaceState({ xuyu: true, depth }, "", pathForTab(route.tab));
    emit({ route, activeTab: route.tab });
    return;
  }
  if (state.route.kind === "secondary" && state.route.path === route.path) return;
  window.history.pushState({ xuyu: true, depth: depth + 1 }, "", route.path);
  emit({ route, activeTab: state.activeTab });
}

/** 返回上一级：优先走浏览器 History（Android 系统返回同路径），栈底则回落到一级 Tab。 */
export function goBack(fallbackTab?: TabKey): void {
  const depth = depthOf(window.history.state);
  if (depth > 0) {
    window.history.back();
    return;
  }
  navigate(pathForTab(fallbackTab ?? state.activeTab));
}

export function subscribeNav(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getNavSnapshot(): NavState {
  return state;
}

export function useNav(): NavState {
  return useSyncExternalStore(subscribeNav, getNavSnapshot, getNavSnapshot);
}

/** 仅供单元测试：卸载监听并回到初始状态。 */
export function resetRouterForTests(): void {
  if (popHandler) window.removeEventListener("popstate", popHandler);
  popHandler = null;
  inited = false;
  state = { route: { kind: "tab", tab: "messages" }, activeTab: "messages" };
}