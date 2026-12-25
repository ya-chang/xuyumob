import { useSyncExternalStore } from "react";
import {
  PAGE_EXIT_MS,
  isExitActive,
  pageInstanceKey,
  reducedMotion,
  shouldExitPage,
  type NavDirection,
  type PageExit,
} from "./page-exit";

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
  { key: "moments", path: "/moments", label: "动态", icon: "aperture" },
  { key: "me", path: "/me", label: "我的", icon: "user" },
] as const;

export interface SecondaryDef {
  path: string;
  pageId: string;
  title: string;
  parentTab: TabKey;
  /** 路径参数名（如 friendId）；配置后同时匹配 `/path/:param` 形式的深链 */
  param?: string;
}

/** 二级页占位路由（对应 S2 页面地图 P05–P15），M0 只做路由与返回行为。 */
export const SECONDARY_ROUTES: readonly SecondaryDef[] = [
  { path: "/chat", pageId: "P05", title: "聊天", parentTab: "messages", param: "friendId" },
  { path: "/friend", pageId: "P06", title: "朋友详情", parentTab: "contacts", param: "id" },
  { path: "/friend-edit", pageId: "P07", title: "编辑朋友", parentTab: "contacts", param: "id" },
  { path: "/friend-new", pageId: "P08", title: "新建朋友", parentTab: "contacts" },
  { path: "/moment", pageId: "P09", title: "动态详情", parentTab: "moments", param: "id" },
  { path: "/moment-publish", pageId: "P09P", title: "发布动态", parentTab: "moments" },
  { path: "/moment-list", pageId: "P03L", title: "动态列表", parentTab: "moments", param: "id" },
  { path: "/me-edit", pageId: "P04E", title: "编辑资料", parentTab: "me" },
  { path: "/appearance", pageId: "P10", title: "主题外观", parentTab: "me" },
  { path: "/plugins", pageId: "P11", title: "插件中心", parentTab: "me" },
  { path: "/model-service", pageId: "P12", title: "模型服务", parentTab: "me", param: "id" },
  { path: "/backup", pageId: "P13", title: "数据备份", parentTab: "me" },
  { path: "/settings", pageId: "P14", title: "设置", parentTab: "me" },
  { path: "/about", pageId: "P15", title: "关于", parentTab: "me" },
  // M8 新增（Demo 第 18 屏）：设计规格展示页 / 首次启动引导
  { path: "/onboarding", pageId: "P00", title: "新手引导", parentTab: "me" },
] as const;

export type Route =
  | { kind: "tab"; tab: TabKey }
  | {
      kind: "secondary";
      path: string;
      pageId: string;
      title: string;
      parentTab: TabKey;
      params: Record<string, string>;
    };

export interface NavState {
  route: Route;
  activeTab: TabKey;
  /** 历史栈深度（与 history.state.depth 同口径），popstate 判方向用。 */
  depth: number;
  /** 导航序号：每次 emit +1，页面实例 key 的组成部分。 */
  seq: number;
  /** 本次导航方向：pop 为返回语义；入场动画只挂非 pop。 */
  direction: NavDirection;
  /** 进行中的退出滑出（emit 时一次判定，锁与离场宿主共用 until）；无则 null。
   *  滑出期内前进导航时原样携带（同一对象引用），到期后下一次 emit 清掉。 */
  exit: PageExit<Extract<Route, { kind: "secondary" }>> | null;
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
      path,
      pageId: sec.pageId,
      title: sec.title,
      parentTab: sec.parentTab,
      params: {},
    };
  }
  // 带参数深链：/chat/:friendId、/friend/:id、/friend-edit/:id 等
  const segs = path.split("/").filter((s) => s !== "");
  if (segs.length === 2) {
    const def = SECONDARY_ROUTES.find((r) => r.param && r.path === `/${segs[0]}`);
    if (def) {
      let value = segs[1];
      try {
        value = decodeURIComponent(value);
      } catch {
        /* 保留原样 */
      }
      return {
        kind: "secondary",
        path,
        pageId: def.pageId,
        title: def.title,
        parentTab: def.parentTab,
        params: { [def.param as string]: value },
      };
    }
  }
  return null;
}

export function pathForTab(tab: TabKey): string {
  return TABS.find((t) => t.key === tab)?.path ?? HOME_PATH;
}

let state: NavState = {
  route: { kind: "tab", tab: "messages" },
  activeTab: "messages",
  depth: 0,
  seq: 0,
  direction: "init",
  exit: null,
};
const listeners = new Set<() => void>();
let inited = false;
let popHandler: (() => void) | null = null;

// ---- 未保存守卫（F7A：页内返回/系统返回键/侧滑手势全部先过守卫） ----
export type LeaveIntent = { kind: "back" } | { kind: "nav"; path: string };
/** 返回 true 放行；返回 false 拦截（弹窗由页面自己渲染，选完调 forceLeave）。 */
export type LeaveGuard = (intent: LeaveIntent) => boolean;
let leaveGuard: { fn: LeaveGuard; seq: number } | null = null;
let bypassGuardOnce = false;
let bypassTimer: ReturnType<typeof setTimeout> | null = null;
/** 程序化返回已获准的一次性旁路：带超时失效，history.back() 若没产生
 * popstate（栈已到底等），残留标志不会误放行下一次真实返回（审计 R6）。 */
function armBypassGuardOnce(): void {
  bypassGuardOnce = true;
  if (bypassTimer) clearTimeout(bypassTimer);
  bypassTimer = setTimeout(() => {
    bypassGuardOnce = false;
    bypassTimer = null;
  }, 1000);
}
function consumeBypassGuardOnce(): boolean {
  if (!bypassGuardOnce) return false;
  bypassGuardOnce = false;
  if (bypassTimer) clearTimeout(bypassTimer);
  bypassTimer = null;
  return true;
}

// ---- 弹层返回拦截（审计修复 B 组：抽屉/全屏预览开着时系统返回先关顶层弹层，
// 不直接退页/退出。拦截器栈顶优先；返回 true 表示已处理，路由不切换。
// Tab 层弹层自压历史条目（见 Sheet），弹出后落点与当前路由同路径、无需补条目；
// 二级页弹层弹出落点是上一页，需把当前页条目补回，后续返回仍逐级退。----
export type BackInterceptor = () => boolean;
/** seq = 注册时的导航序号：退出滑出期据此区分拦截器属于离场页
 *  （seq < exit.startedSeq，吞）还是落点页新开弹层（>=，放行关闭）。 */
const backInterceptors: { fn: BackInterceptor; seq: number }[] = [];
let suppressPopstateOnce = false;
let suppressTimer: ReturnType<typeof setTimeout> | null = null;
/** history.back() traversal 在途锁：页内返回连点/系统返回连滑不排队两次
 * traversal 跳级；popstate 到达即解锁，超时兜底防锁死。 */
let backTraversalInFlight = false;
let backTraversalTimer: ReturnType<typeof setTimeout> | null = null;
function endBackTraversal(): void {
  backTraversalInFlight = false;
  if (backTraversalTimer) clearTimeout(backTraversalTimer);
  backTraversalTimer = null;
}

export function registerBackInterceptor(fn: BackInterceptor): () => void {
  const entry = { fn, seq: state.seq };
  backInterceptors.push(entry);
  return () => {
    const i = backInterceptors.indexOf(entry);
    if (i >= 0) backInterceptors.splice(i, 1);
  };
}

/** 退出滑出吞没锁 = state.exit 是否未到期（与离场宿主卸载同一截止时刻，
 *  单调时钟 performance.now，不受系统时钟调整影响）。 */
function exitLocked(): boolean {
  return isExitActive(state.exit);
}

/** 滑出期内顶层拦截器若是落点页新开弹层，返回它（放行关闭）；离场页的返回 null（吞）。 */
function landingInterceptor(): BackInterceptor | null {
  const top = backInterceptors[backInterceptors.length - 1];
  if (!top || !state.exit) return null;
  return top.seq >= state.exit.startedSeq ? top.fn : null;
}

/** 把当前落点条目补回历史（popstate 已退一格但本次遍历被吞/被拦截时）。 */
function restoreCurrentEntry(): void {
  const currentPath =
    state.route.kind === "secondary" ? state.route.path : pathForTab(state.route.tab);
  if (window.location.pathname !== currentPath) {
    window.history.pushState(
      { xuyu: true, depth: depthOf(window.history.state) + 1 },
      "",
      currentPath,
    );
  }
}

/** 弹层 UI 关闭时消费自压历史条目的 history.back()：下一次 popstate 静默吞掉，
 * 不触发离开守卫、不切换路由。 */
export function suppressNextPopstate(): void {
  suppressPopstateOnce = true;
  if (suppressTimer) clearTimeout(suppressTimer);
  suppressTimer = setTimeout(() => {
    suppressPopstateOnce = false;
    suppressTimer = null;
  }, 1000);
}

export function setLeaveGuard(guard: LeaveGuard | null): void {
  leaveGuard = guard ? { fn: guard, seq: state.seq } : null;
}

function allowLeave(intent: LeaveIntent): boolean {
  // 先消费一次性旁路再谈滑出期放行：原顺序会在滑出期把旁路残留下来，
  // 误放行 1s 内的下一次真实返回（跳过未保存守卫）。
  if (consumeBypassGuardOnce()) return true;
  // 滑出期：离场页残留守卫不再拦前进导航（弹窗会渲染进 inert 离场页）；
  // 落点页新设的守卫（seq >= startedSeq）照常咨询。返回意图已被吞没锁
  // 在此之前挡下，不经这里。
  if (
    exitLocked() &&
    (!leaveGuard || leaveGuard.seq < (state.exit?.startedSeq ?? 0))
  ) {
    return true;
  }
  return leaveGuard ? leaveGuard.fn(intent) : true;
}

/** 弹窗三选一后「保存并退出 / 不保存退出」的强制出口（跳过守卫执行原意图）。
 *  审计⑪：不在此预置旁路——导航路径不经过 allowLeave，预置会残留误放行下一次返回；
 *  走 History 的返回由 goBackInternal 在 popstate 前自行置一次性旁路。 */
export function forceLeave(intent: LeaveIntent, fallbackTab?: TabKey): void {
  // 滑出期内强制返回同口径吞掉（防定时 forceLeave 二次退栈），并清掉
  // 可能已武装的一次性旁路，防残留误放行。
  if (intent.kind === "back" && exitLocked()) {
    consumeBypassGuardOnce();
    return;
  }
  if (intent.kind === "back") {
    goBackInternal(fallbackTab);
  } else {
    navigateInternal(intent.path);
  }
}

function emit(
  next: { route: Route; activeTab: TabKey; depth: number },
  direction: NavDirection,
) {
  const from = state.route;
  const seq = state.seq + 1;
  // 退出判定全仓只做这一次（短路：非候选不查 reduced-motion）；
  // 结果随 NavState 下发，锁与离场宿主共用同一 until，不再双算双计时。
  const exit: NavState["exit"] =
    shouldExitPage(from, next.route, direction) && !reducedMotion()
      ? {
          route: from as Extract<Route, { kind: "secondary" }>,
          key: pageInstanceKey(from, state.seq),
          until: performance.now() + PAGE_EXIT_MS,
          startedSeq: seq,
        }
      : isExitActive(state.exit)
        ? state.exit // 滑出未完时前进：离场页照常滑出到期卸载
        : null;
  state = { ...next, seq, direction, exit };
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
    emit({ route: { kind: "tab", tab: "messages" }, activeTab: "messages", depth: 0 }, "pop");
    return;
  }
  const depth = depthOf(window.history.state);
  // popstate 多为返回；浏览器前进键 depth 变大，按 push 只播入场。
  const direction: NavDirection = depth > state.depth ? "push" : "pop";
  if (route.kind === "tab") {
    emit({ route, activeTab: route.tab, depth }, direction);
  } else {
    emit({ route, activeTab: state.activeTab, depth }, direction);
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
    emit({ route: { kind: "tab", tab: "messages" }, activeTab: "messages", depth: 0 }, "init");
  } else if (route.kind === "tab") {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", pathForTab(route.tab));
    emit({ route, activeTab: route.tab, depth: 0 }, "init");
  } else {
    window.history.replaceState({ xuyu: true, depth: 0, sentinel: true }, "", HOME_PATH);
    window.history.pushState({ xuyu: true, depth: 1 }, "", route.path);
    emit({ route, activeTab: route.parentTab, depth: 1 }, "init");
  }
  popHandler = () => {
    endBackTraversal();
    if (suppressPopstateOnce) {
      suppressPopstateOnce = false;
      if (suppressTimer) clearTimeout(suppressTimer);
      suppressTimer = null;
      return;
    }
    // 退出滑出期内的再次 popstate：历史已退一格。落点页新开弹层的拦截器
    // 放行关闭；其余一律吞并补回落点条目，栈与路由保持滑出落点不变。
    // suppress（弹层自压条目消费）已在上方先行，不受影响。
    if (exitLocked()) {
      landingInterceptor()?.();
      restoreCurrentEntry();
      return;
    }
    // 弹层优先于离开守卫：顶层抽屉/预览先关（离开确认抽屉本身也在栈内，
    // 其关闭即「继续编辑」）。程序化已获准的返回（bypass）不拦截。
    if (!bypassGuardOnce && backInterceptors.length > 0) {
      const top = backInterceptors[backInterceptors.length - 1];
      if (top.fn()) {
        restoreCurrentEntry();
        return;
      }
    }
    if (!allowLeave({ kind: "back" })) {
      // 守卫拦截（弹窗由页面渲染）：把刚弹出的历史条目补回，页面原地不动
      restoreCurrentEntry();
      return;
    }
    syncFromLocation();
  };
  window.addEventListener("popstate", popHandler);
}

function navigateInternal(path: string): void {
  const route = matchRoute(path);
  if (!route) return;
  if (route.kind === "tab") {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", pathForTab(route.tab));
    // 二级页离开到 Tab 一律返回语义（goBack 栈底回落亦经此），播退出滑出。
    emit(
      { route, activeTab: route.tab, depth: 0 },
      state.route.kind === "secondary" ? "pop" : "tab",
    );
    return;
  }
  if (state.route.kind === "secondary" && state.route.path === route.path) return;
  const depth = depthOf(window.history.state);
  window.history.pushState({ xuyu: true, depth: depth + 1 }, "", route.path);
  emit({ route, activeTab: state.activeTab, depth: depth + 1 }, "push");
}

/** 前往某个路由：一级 Tab 用 replaceState（不堆栈），二级页 pushState（可返回）。
 *  depth 语义：Tab 条目一律 depth=0（二级页内跳 Tab 时归零，防止 goBack 误退历史）；
 *  二级页 depth = 父条目 depth + 1。 */
export function navigate(path: string): void {
  if (!allowLeave({ kind: "nav", path })) return;
  navigateInternal(path);
}

/** 替换当前历史条目（创建完成落详情等「退出当前表单」场景）。 */
export function replaceRoute(path: string): void {
  if (!allowLeave({ kind: "nav", path })) return;
  const route = matchRoute(path);
  if (!route) return;
  if (route.kind === "tab") {
    window.history.replaceState({ xuyu: true, depth: 0 }, "", pathForTab(route.tab));
    emit(
      { route, activeTab: route.tab, depth: 0 },
      state.route.kind === "secondary" ? "pop" : "tab",
    );
    return;
  }
  window.history.replaceState({ xuyu: true, depth: depthOf(window.history.state) }, "", route.path);
  emit(
    { route, activeTab: state.activeTab, depth: depthOf(window.history.state) },
    "replace",
  );
}

function goBackInternal(fallbackTab?: TabKey): void {
  const depth = depthOf(window.history.state);
  if (depth > 0) {
    if (backTraversalInFlight) return; // 连点/连滑：上一次退栈未落地，不再排队
    backTraversalInFlight = true;
    backTraversalTimer = setTimeout(endBackTraversal, 800);
    // popstate 里还要过一次守卫，这里已获准，置一次性旁路
    armBypassGuardOnce();
    window.history.back();
    return;
  }
  navigateInternal(pathForTab(fallbackTab ?? state.activeTab));
}

// ---- 系统返回统一接管（1.0.18 模块 C）----
// App 注册 Tauri onBackButtonPress 后，系统返回不再自行 finish/退栈，
// 每次都进这里按固定优先级处理，Tab 层栈底也不再直接退出（审计 R1–R3）：
// 顶层弹层（Sheet/图片预览，closeDisabled 吞掉且可重复）→ 未保存守卫 →
// 二级页退栈 → 非消息 Tab 回消息 Tab → 消息 Tab 双击退出。
export type SystemBackOutcome = "layer" | "guard" | "back" | "home" | "exit-hint" | "exit";
export interface SystemBackDeps {
  /** 双击确认后真正退出（App 注入 Tauri exit）；未注入则只返回 "exit" 不动作。 */
  exit?: () => void;
  /** 首次在消息 Tab 返回时的提示（App 注入 toast）。 */
  onExitHint?: () => void;
  /** 供测试注入时钟。 */
  now?: number;
}
const EXIT_DOUBLE_TAP_MS = 2000;
let lastExitHintAt = 0;

export function handleSystemBack(deps: SystemBackDeps = {}): SystemBackOutcome {
  const now = deps.now ?? Date.now();
  // 退栈 traversal 在途时连滑直接忽略，防跳级/防误触双击退出计时
  if (backTraversalInFlight) return "back";
  // 退出滑出期连滑吞掉（不落 Tab 语义防误触双击退出、不触发离场页残留
  // 拦截器/守卫）；但落点页新开弹层的拦截器放行，先关弹层。
  if (exitLocked()) {
    const landing = landingInterceptor();
    if (landing && landing()) {
      lastExitHintAt = 0;
      return "layer";
    }
    return "back";
  }
  if (backInterceptors.length > 0) {
    const top = backInterceptors[backInterceptors.length - 1];
    if (top.fn()) {
      lastExitHintAt = 0;
      return "layer";
    }
  }
  if (state.route.kind === "secondary") {
    lastExitHintAt = 0;
    if (!allowLeave({ kind: "back" })) return "guard"; // 三选一弹窗由页面渲染
    goBackInternal(state.route.parentTab);
    return "back";
  }
  if (state.route.tab !== "messages") {
    lastExitHintAt = 0;
    navigateInternal(HOME_PATH);
    return "home";
  }
  if (now - lastExitHintAt <= EXIT_DOUBLE_TAP_MS && lastExitHintAt > 0) {
    lastExitHintAt = 0;
    deps.exit?.();
    return "exit";
  }
  lastExitHintAt = now;
  deps.onExitHint?.();
  return "exit-hint";
}

/** 返回上一级：优先走浏览器 History（Android 系统返回同路径），栈底则回落到一级 Tab。 */
export function goBack(fallbackTab?: TabKey): void {
  // 滑出期连点返回先吞（离场返回键已 inert，落点程序化调用同口径），
  // 并清一次性旁路防残留。
  if (exitLocked()) {
    consumeBypassGuardOnce();
    return;
  }
  if (!allowLeave({ kind: "back" })) return;
  goBackInternal(fallbackTab);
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
  leaveGuard = null;
  consumeBypassGuardOnce();
  backInterceptors.length = 0;
  suppressPopstateOnce = false;
  if (suppressTimer) clearTimeout(suppressTimer);
  suppressTimer = null;
  endBackTraversal();
  lastExitHintAt = 0;
  state = {
    route: { kind: "tab", tab: "messages" },
    activeTab: "messages",
    depth: 0,
    seq: 0,
    direction: "init",
    exit: null,
  };
}