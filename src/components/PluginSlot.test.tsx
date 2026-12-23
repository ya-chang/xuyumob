import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginSlot, pluginScopeAllows, pluginSlotLimit } from "./PluginSlot";
import { TabBar } from "./TabBar";

const pluginApiMock = vi.hoisted(() => ({
  list: vi.fn(),
  setEnabled: vi.fn().mockResolvedValue(undefined),
  uninstall: vi.fn().mockResolvedValue(undefined),
}));
const socialApiMock = vi.hoisted(() => ({
  conversationList: vi.fn().mockResolvedValue([]),
  momentList: vi.fn().mockResolvedValue([]),
}));

vi.mock("../lib/api", () => ({
  pluginApi: pluginApiMock,
  socialApi: socialApiMock,
  api: {
    friendList: vi.fn().mockResolvedValue([
      { id: "f1", name: "小雨", remark: null },
      { id: "f2", name: "阿哲", remark: "哲哥" },
    ]),
  },
}));
vi.mock("../lib/router", () => ({
  registerBackInterceptor: () => () => undefined,
  suppressNextPopstate: vi.fn(),
  setLeaveGuard: vi.fn(),
  forceLeave: vi.fn(),
  navigate: vi.fn(),
  TABS: [
    { key: "messages", path: "/messages", label: "消息", icon: "message-circle" },
    { key: "contacts", path: "/contacts", label: "通讯录", icon: "users" },
    { key: "moments", path: "/moments", label: "动态", icon: "aperture" },
    { key: "me", path: "/me", label: "我的", icon: "user" },
  ],
}));

function plugin(over: Record<string, unknown> = {}) {
  const base = {
    id: "diary",
    name: "朋友日记",
    version: "1.0.0",
    kind: "emoji",
    author: "x",
    description: "记日记",
    permissions: ["本地日记数据"],
    scope: "global",
    enabled: true,
    verified: true,
    trust: "official",
    manifest: {
      id: "diary",
      name: "朋友日记",
      version: "1.0.0",
      kind: "emoji",
      author: "x",
      description: "记日记",
      permissions: ["本地日记数据"],
      scope: "global",
      ui: [
        { slot: "tabbar.slot", label: "日记", icon: "book", action: "open:/moments" },
        { slot: "topbar.slot", label: "日记", icon: "book", action: "open:/moments" },
        { slot: "mine.entries", label: "日记", icon: "book", action: "open:/moments" },
      ],
    },
  };
  return { ...base, ...over };
}

describe("PluginSlot 定版接线", () => {
  beforeEach(() => {
    localStorage.clear(); localStorage.setItem("xuyu.app.language", "zh-CN");
    pluginApiMock.list.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("限数口径：底栏/顶栏 1，附件 4，其余不限；作用域过滤", () => {
    expect(pluginSlotLimit("tabbar.slot")).toBe(1);
    expect(pluginSlotLimit("topbar.slot")).toBe(1);
    expect(pluginSlotLimit("chat.attach")).toBe(4);
    expect(pluginSlotLimit("mine.entries")).toBe(Number.POSITIVE_INFINITY);
    expect(pluginScopeAllows("chat.attach", "friend:f1", "f1")).toBe(true);
    expect(pluginScopeAllows("chat.attach", "friend:f1", "f2")).toBe(false);
    expect(pluginScopeAllows("tabbar.slot", "friend:f1")).toBe(false);
    expect(pluginScopeAllows("mine.entries", "friend:f1")).toBe(true);
    expect(pluginScopeAllows("topbar.slot", "global")).toBe(true);
  });

  it("tabbar.slot Tab 形且最多 1 个，位于「我的」之前；点按打开插件页面容器", async () => {
    const second = plugin({ id: "diary2", name: "日记二" });
    (second.manifest as { ui: unknown[] }).ui = [
      { slot: "tabbar.slot", label: "二号", icon: "book", action: "open:/me" },
    ];
    pluginApiMock.list.mockResolvedValue([plugin(), second]);
    const { container } = render(<TabBar active="messages" />);
    const item = await screen.findByTestId("plugin-slot-item-diary:日记");
    expect(item.className).toContain("tab-item");
    expect(item.textContent).toContain("日记");
    expect(screen.queryByTestId("plugin-slot-item-diary2:二号")).toBeNull();
    const order = [...container.querySelectorAll(".tab-item")].map((el) => el.textContent);
    expect(order[order.length - 2]).toContain("日记");
    expect(order[order.length - 1]).toContain("我的");
    fireEvent.click(item);
    expect(await screen.findByTestId("plugin-page")).toBeTruthy();
    expect(screen.getByTestId("plugin-page").textContent).toContain("插件页面容器");
  });

  it("topbar.slot 纯图标钮最多 1 个（四主页由 TabPages 放置，本组件支持）", async () => {
    pluginApiMock.list.mockResolvedValue([plugin()]);
    render(<PluginSlot id="topbar.slot" />);
    const item = await screen.findByTestId("plugin-slot-item-diary:日记");
    expect(item.className).toContain("icon-button");
    expect(item.getAttribute("aria-label")).toContain("日记");
    expect(item.textContent).not.toContain("日记");
  });

  it("mine.entries 无入口整区不渲染；有入口点按进已安装详情，启用范围可切换", async () => {
    const { rerender, container } = render(<PluginSlot id="mine.entries" />);
    // 1.0.14 demo 定版：无插件时整区不渲染（无常驻标题/空态行）
    await vi.waitFor(() => expect(pluginApiMock.list).toHaveBeenCalled());
    expect(screen.queryByText("插件入口")).toBeNull();
    expect(screen.queryByTestId("plugin-slot-empty-mine.entries")).toBeNull();
    expect(container.firstChild).toBeNull();

    pluginApiMock.list.mockResolvedValue([plugin()]);
    window.dispatchEvent(new Event("xuyu-plugins-changed"));
    rerender(<PluginSlot id="mine.entries" key="with-plugin" />);
    const item = await screen.findByTestId("plugin-slot-item-diary:日记");
    expect(item.textContent).toContain("朋友日记");
    fireEvent.click(item);
    expect(await screen.findByTestId("plugin-detail")).toBeTruthy();
    expect(screen.getByTestId("plugin-detail-kv").textContent).toContain("本地日记数据");
    // 启用范围：全局 -> 按朋友 -> 选朋友，本机保存并广播
    fireEvent.click(screen.getByTestId("plugin-scope-perf"));
    fireEvent.click(await screen.findByTestId("plugin-scope-friend-f2"));
    expect(localStorage.getItem("xuyu.plugin.scope.diary")).toBe("friend:f2");
    expect(screen.getByTestId("plugin-detail-note").textContent).toContain("按朋友");
    fireEvent.click(screen.getByTestId("plugin-scope-global"));
    expect(localStorage.getItem("xuyu.plugin.scope.diary")).toBe("global");
  });

  it("chat.attach 网格格最多 4 个，超出折叠「更多插件」", async () => {
    const many = plugin();
    (many.manifest as { ui: unknown[] }).ui = Array.from({ length: 6 }, (_, i) => ({
      slot: "chat.attach",
      label: `入口${i}`,
      icon: "puzzle",
      action: "open:/me",
    }));
    pluginApiMock.list.mockResolvedValue([many]);
    render(
      <div className="chat-attach-panel__grid">
        <PluginSlot id="chat.attach" friendId="f1" />
      </div>,
    );
    expect(await screen.findByTestId("plugin-slot-item-diary:入口0")).toBeTruthy();
    expect(screen.getByTestId("plugin-slot-item-diary:入口0").className).toContain("chat-attach-panel__item");
    expect(screen.queryByTestId("plugin-slot-item-diary:入口5")).toBeNull();
    fireEvent.click(screen.getByTestId("plugin-slot-more-chat.attach"));
    expect(await screen.findByTestId("plugin-slot-item-diary:入口5")).toBeTruthy();
  });

  it("按朋友作用域：只在该朋友聊天 slot 出现", async () => {
    const scoped = plugin();
    (scoped.manifest as { scope: string }).scope = "friend:f1";
    (scoped.manifest as { ui: unknown[] }).ui = [
      { slot: "chat.attach", label: "专属", icon: "puzzle", action: "open:/me" },
    ];
    pluginApiMock.list.mockResolvedValue([scoped]);
    const { rerender } = render(<PluginSlot id="chat.attach" friendId="f2" />);
    await waitFor(() => expect(pluginApiMock.list).toHaveBeenCalled());
    expect(screen.queryByTestId("plugin-slot-item-diary:专属")).toBeNull();
    rerender(<PluginSlot id="chat.attach" friendId="f1" key="f1" />);
    expect(await screen.findByTestId("plugin-slot-item-diary:专属")).toBeTruthy();
  });
  it("受限模式：verified 禁高风险挂点（底栏）但低风险入口放行；unverified 全部不注入", async () => {
    pluginApiMock.list.mockResolvedValue([plugin({ trust: "verified", blockedSlots: ["tabbar.slot", "topbar.slot"] })]);
    const { rerender } = render(<PluginSlot id="tabbar.slot" />);
    await waitFor(() => expect(pluginApiMock.list).toHaveBeenCalled());
    expect(screen.queryByTestId("plugin-slot-item-diary:日记")).toBeNull();

    rerender(<PluginSlot id="mine.entries" key="mine-verified" />);
    const item = await screen.findByTestId("plugin-slot-item-diary:日记");
    expect(item.textContent).toContain("已签名 · 受限");
    fireEvent.click(item);
    const kv = await screen.findByTestId("plugin-detail-kv");
    expect(kv.textContent).toContain("非官方");
    expect(kv.textContent).toContain("不自动更新");
    expect(kv.textContent).toContain("受限模式拦截：底栏、顶栏");

    pluginApiMock.list.mockResolvedValue([plugin({ trust: "unverified", verified: false })]);
    window.dispatchEvent(new Event("xuyu-plugins-changed"));
    rerender(<PluginSlot id="mine.entries" key="mine-unverified" />);
    await waitFor(() =>
      expect(screen.queryByTestId("plugin-slot-item-diary:日记")).toBeNull(),
    );
  });
});
