import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPage, contextLevel, MAX_MESSAGE_CHARS } from "./ChatPage";
import { navigate } from "../lib/router";

const chatApiMock = vi.hoisted(() => ({
  init: vi.fn(),
  messages: vi.fn(),
  deleteMessage: vi.fn(),
  send: vi.fn(),
  stop: vi.fn(),
  retry: vi.fn(),
  compress: vi.fn(),
}));

const socialApiMock = vi.hoisted(() => ({
  conversationList: vi.fn().mockResolvedValue([]),
  conversationSetDraft: vi.fn().mockResolvedValue(undefined),
  conversationMarkRead: vi.fn().mockResolvedValue(undefined),
  conversationSetFlags: vi.fn().mockResolvedValue(undefined),
  relationStats: vi.fn().mockResolvedValue(null),
  conversationClear: vi.fn().mockResolvedValue(0),
  searchAll: vi.fn().mockResolvedValue({ friends: [], messages: [] }),
  meProfileGet: vi.fn().mockResolvedValue(null),
}));

const apiMock = vi.hoisted(() => ({
  friendGet: vi.fn().mockResolvedValue({
    full: { name: "小雨", avatarPath: null, schedule: { start: "23:00", end: "07:00", enabled: true, restReply: "normal", patSuffix: "" } },
  }),
  friendSave: vi.fn().mockResolvedValue({}),
  settingSet: vi.fn().mockResolvedValue(undefined),
  settingGet: vi.fn().mockResolvedValue(null),
}));

const pluginApiMock = vi.hoisted(() => ({
  list: vi.fn().mockResolvedValue([]),
  promptEntries: vi.fn().mockResolvedValue([]),
  emojiImages: vi.fn().mockResolvedValue([]),
  sendEmoji: vi.fn().mockResolvedValue("e1"),
}));

vi.mock("../lib/api", () => ({
  chatApi: chatApiMock,
  socialApi: socialApiMock,
  pluginApi: pluginApiMock,
  appApi: { notifyPost: vi.fn().mockResolvedValue(undefined) },
  inQuietHours: () => false,
  playNotifySound: vi.fn().mockResolvedValue(true),
  onChatEvent: () => Promise.resolve(() => undefined),
  roughTokens: (s: string) => Math.ceil(s.length / 2),
  SETTING_KEYS: {
    showTokenUsage: "chat.show_token_usage",
    showThinking: "chat.show_thinking",
    showContextBar: "chat.show_context_bar",
    enterSend: "chat.enter_send",
    splitPace: "chat.split_pace",
    notifyEnabled: "notify.enabled",
    notifyQuietStart: "notify.quiet_start",
    notifyQuietEnd: "notify.quiet_end",
    notifySound: "notify.sound",
    ttsRate: "tts.rate",
    lockEnabled: "lock.enabled",
    lockTiming: "lock.timing",
    language: "app.language",
    memoryTokenBudget: "memory.token_budget",
    summaryTokenBudget: "memory.summary_token_budget",
    recentRounds: "chat.recent_rounds",
  },
  MEMORY_TOKEN_BUDGET_DEFAULT: 600,
  MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT: 200,
  RECENT_ROUNDS_DEFAULT: 15,
  parseMemoryTokenBudget: (raw: string | null | undefined) => {
    const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? Math.min(2000, Math.max(200, n)) : 600;
  },
  parseSummaryTokenBudget: (raw: string | null | undefined) => {
    const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? Math.min(1000, Math.max(0, n)) : 200;
  },
  parseRecentRounds: (raw: string | null | undefined) => {
    const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? Math.min(100, Math.max(5, n)) : 15;
  },
  m9Api: {
    promptPackList: vi.fn().mockResolvedValue([]),
    promptPackSave: vi.fn().mockResolvedValue("p1"),
    promptPackDelete: vi.fn().mockResolvedValue(true),
    promptPackReorder: vi.fn().mockResolvedValue(undefined),
    promptPackSetEnabled: vi.fn().mockResolvedValue(true),
    contextUsage: vi.fn().mockResolvedValue({ personaTokens: 300, memoryTokens: 120, historyTokens: 800, thinkingTokens: 60, totalTokens: 1280, contextWindow: 128000 }),
    memoryStats: vi.fn().mockResolvedValue({ anchorCount: 2, activeCount: 3, ephemeralCount: 1, summaryCount: 1, lastInjectTokens: 120 }),
    memoryEntries: vi.fn().mockResolvedValue([]),
    memoryAnchorAdd: vi.fn().mockResolvedValue("m1"),
    memoryAnchorDelete: vi.fn().mockResolvedValue(true),
    memoryAnchorClear: vi.fn().mockResolvedValue(0),
    sendAttachment: vi.fn().mockResolvedValue({ id: "x1" }),
  },
  api: apiMock,
}));

vi.mock("../lib/router", () => ({
  registerBackInterceptor: () => () => undefined,
  suppressNextPopstate: vi.fn(),
  setLeaveGuard: vi.fn(),
  forceLeave: vi.fn(),
  goBack: vi.fn(),
  navigate: vi.fn(),
  useNav: () => ({
    route: {
      kind: "secondary",
      pageId: "P05",
      path: "/chat",
      title: "聊天",
      parentTab: "messages",
      params: { friendId: "f1" },
      depth: 1,
    },
  }),
}));

function baseInit(overrides: Record<string, unknown> = {}) {
  return {
    friendId: "f1",
    name: "小雨",
    remark: null,
    avatar: null,
    wakeStart: "23:00",
    wakeEnd: "07:00",
    scheduleEnabled: true,
    restReply: "normal",
    patSuffix: "",
    bound: true,
    model: "mock-model",
    contextWindow: 128000,
    promptPackTokens: 0,
    maxOutputTokens: 1024,
    summaryMode: "local",
    showTokenUsage: true,
    showThinking: false,
    greeting: null,
    generating: false,
    usage: {
      session: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
      last7Days: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
      last30Days: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
      todayTokens: 0,
      dailyWarnTokens: 200000,
    },
    ...overrides,
  };
}

describe("ChatPage", () => {
  beforeEach(() => {
    localStorage.clear(); // 作息等前端状态 per friend，测试间隔离
    chatApiMock.init.mockResolvedValue(baseInit());
    chatApiMock.messages.mockResolvedValue([]);
    chatApiMock.send.mockResolvedValue(undefined);
    chatApiMock.stop.mockResolvedValue(undefined);
    chatApiMock.retry.mockResolvedValue(undefined);
    chatApiMock.compress.mockResolvedValue({ merged: 1, pruned: 0, promoted: 0, summariesBefore: 2, summariesAfter: 1 });
    chatApiMock.deleteMessage.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("上下文条：常驻（M8 Demo 规格栏），首轮显示「发送后显示」（审计⑦：真实 usage 口径）", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ promptPackTokens: 999 }));
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    const bar = screen.getByTestId("chat-context-bar");
    // 审计⑦：占用=上一轮真实 usage 输入 Token，首轮无数据明示「发送后显示」，不做本地估算
    expect(bar.textContent).toContain("发送后显示");
    expect(bar.textContent).not.toContain("粗略估算");
    expect(bar.textContent).not.toContain("提示词包约"); // 1.0.16：本地估算 Token 数字删
    expect(bar.querySelector(".num-roll") || bar.textContent).toBeTruthy();
  });

  it("发送走 chat_send，停止按钮在生成中出现", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "在吗" } });
    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() => expect(chatApiMock.send).toHaveBeenCalledWith("f1", "在吗", undefined, null, null));
    // 发送后进入生成态 → 停止键
    await waitFor(() => expect(screen.getByTestId("chat-stop")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-stop"));
    await waitFor(() => expect(chatApiMock.stop).toHaveBeenCalledWith("f1"));
  });

  it("未绑定模型时可输入，点发送弹绑定引导（定版）", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ bound: false }));
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    expect(screen.getByTestId("chat-input")).toBeEnabled();
    expect(screen.getByTestId("chat-input").getAttribute("placeholder")).toBeNull(); // 1.0.18 输入框删 placeholder
    expect(screen.queryByTestId("chat-unbound-bar")).toBeNull();
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "在吗" } });
    expect(screen.getByTestId("chat-send")).toBeEnabled();
    fireEvent.click(screen.getByTestId("chat-send"));
    expect(await screen.findByTestId("chat-bind-guide")).toBeTruthy();
    expect(chatApiMock.send).not.toHaveBeenCalled();
  });

  it("失败消息显示错误与重试入口", async () => {
    chatApiMock.messages.mockResolvedValue([
      {
        id: "f-msg",
        friendId: "f1",
        conversationId: "c1",
        role: "assistant",
        content: "",
        status: "failed",
        replyGroupId: "g-fail",
        usageInput: null,
        usageOutput: null,
        usageTotal: null,
        usageSource: null,
        model: null,
        meta: JSON.stringify({ errorKind: "timeout" }),
        createdAt: 2,
      },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-error-f-msg")).toBeTruthy());
    expect(screen.getByTestId("chat-error-f-msg").textContent).toContain("超时");
    fireEvent.click(screen.getByTestId("chat-retry-f-msg"));
    await waitFor(() => expect(chatApiMock.retry).toHaveBeenCalledWith("f1", "g-fail"));
  });

  it("立即压缩唯一入口在占用明细，调用 chat_compress（1.0.16 简洁）", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-more")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-more")); // 聊天设置内已无压缩入口
    await screen.findByTestId("chat-schedule-toggle");
    expect(screen.queryByTestId("chat-compress-now")).toBeNull();
    expect(document.body.textContent).not.toContain("本会话累计"); // Token 展示收上下文条一面
    fireEvent.click(screen.getByText("关闭"));
    fireEvent.click(screen.getByTestId("chat-attach")); // 附件面板亦无压缩/位置/名片
    await screen.findByTestId("attach-panel");
    expect(screen.queryByTestId("attach-compress")).toBeNull();
    expect(screen.queryByTestId("attach-location")).toBeNull();
    expect(screen.queryByTestId("attach-friend-card")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-context-bar"));
    fireEvent.click(await screen.findByTestId("chat-ctx-compress"));
    await waitFor(() => expect(chatApiMock.compress).toHaveBeenCalledWith("f1"));
  });
});

describe("M3 审计④⑥ 回归", () => {
  it("1.0.12：无用量不显示「服务商未返回用量」噪声；分条头像只组首一次", async () => {
    chatApiMock.messages.mockResolvedValue([
      { id: "u1", friendId: "f1", conversationId: "c1", role: "user", content: "在吗", status: "done", replyGroupId: "g0", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null, createdAt: 1 },
      { id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "第一条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 2 },
      { id: "a2", friendId: "f1", conversationId: "c1", role: "assistant", content: "第二条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 3 },
      { id: "a3", friendId: "f1", conversationId: "c1", role: "assistant", content: "第三条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 4 },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a3");
    // 1.0.18：气泡 meta 不显示无用量噪声；上下文条拆状态明示「服务商未返回用量」
    expect(screen.getByTestId("chat-context-bar").textContent).toContain("服务商未返回用量");
    expect(screen.getByTestId("msg-avatar-a1")).toBeTruthy(); // 组首头像
    expect(screen.queryByTestId("msg-avatar-a2")).toBeNull(); // 组内不重复头像
    expect(screen.queryByTestId("msg-avatar-a3")).toBeNull();
  });

  it("1.0.13：meta 显示本条消耗不显缓存命中；思考默认关不露思考行", async () => {
    chatApiMock.messages.mockResolvedValue([
      { id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "你好", status: "done", replyGroupId: "g1", usageInput: 980, usageOutput: 220, usageTotal: 1200, usageSource: "api", model: "m", meta: JSON.stringify({ thinking: "真实推理", cachedTokens: 256 }), createdAt: 1 },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const usage = await screen.findByTestId("msg-usage-a1");
    expect(usage.textContent).toContain("本条消耗 1.2K Token");
    expect(screen.queryByText(/缓存命中/)).toBeNull(); // 缓存只进详情
    expect(screen.queryByTestId("thinking-a1")).toBeNull(); // showThinking=false 默认关
    fireEvent.click(usage);
    const detail = await screen.findByTestId("turn-usage-detail");
    expect(detail.textContent).toContain("缓存命中：256");
    expect(detail.textContent).toContain("输入 Token：980");
  });

  it("1.0.18：思考挂回复组首正文上方；上下文条上轮输入与本条消耗对账", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ showThinking: true, contextWindow: 262144 }));
    chatApiMock.messages.mockResolvedValue([
      { id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "第一条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 2 },
      { id: "a2", friendId: "f1", conversationId: "c1", role: "assistant", content: "第二条", status: "done", replyGroupId: "g1", usageInput: 457, usageOutput: 96, usageTotal: 553, usageSource: "api", model: "m", meta: JSON.stringify({ thinking: "真实推理" }), createdAt: 3 },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    // 思考在组首行（a1）渲染，组末行（a2）不再挂思考
    expect(await screen.findByTestId("thinking-a1")).toBeTruthy();
    expect(screen.queryByTestId("thinking-a2")).toBeNull();
    // 条上：上轮输入 457 · 窗口 256K（1024 进制）；输入+输出=本条消耗 553
    const bar = screen.getByTestId("chat-context-bar");
    expect(bar.textContent).toContain("上轮输入 457 · 窗口 256K");
    // 思考行无（非朋友发言）后缀，展开无前言
    expect(screen.getByTestId("thinking-a1").textContent).toContain("模型思考");
    expect(screen.getByTestId("thinking-a1").textContent).not.toContain("非朋友发言");
    fireEvent.click(screen.getByTestId("thinking-a1").querySelector("button")!);
    expect(screen.getByTestId("thinking-a1").textContent).toContain("真实推理");
    expect(screen.getByTestId("thinking-a1").textContent).not.toContain("不是朋友说的话");
    expect(screen.getByTestId("msg-usage-a2").textContent).toContain("本条消耗 553 Token");
  });

  it("上翻后 finished 不拉回：nearBottom=false 时不触发滚动（审计⑥）", async () => {
    const scrollSpy = vi.fn();
    chatApiMock.messages.mockResolvedValue([
      { id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "你好", status: "done", replyGroupId: "g1", usageInput: 1, usageOutput: 1, usageTotal: 2, usageSource: "api", model: "m", meta: null, createdAt: 1 },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a1");
    const scroller = document.querySelector(".chat-scroll") as HTMLElement | null;
    expect(scroller).toBeTruthy();
    if (!scroller) return;
    scroller.scrollTo = scrollSpy;
    // 模拟用户上翻（离底）：scrollTo 底部距离大
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 100, configurable: true });
    fireEvent.scroll(scroller);
    // nearBottom=false：流结束/新消息到达不强制拉回——此处断言滚动未被自动触发
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

describe("定版：顶栏状态点 / 头像直达 / 引用 / 作息开关 / 插件宿主", () => {
  beforeEach(() => {
    localStorage.clear();
    chatApiMock.init.mockResolvedValue(baseInit());
    chatApiMock.messages.mockResolvedValue([]);
    chatApiMock.send.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const row = (over: Record<string, unknown>) => ({
    id: "m1",
    friendId: "f1",
    conversationId: "c1",
    role: "assistant",
    content: "你好",
    contentType: "text",
    status: "done",
    replyGroupId: null,
    usageInput: null,
    usageOutput: null,
    usageTotal: null,
    usageSource: null,
    model: null,
    meta: null,
    createdAt: 1,
    rowId: 1,
    ...over,
  });

  it("顶栏只显示备注优先的显示名+状态点：无头像/状态文字/模型名，关作息恒绿点", async () => {
    localStorage.setItem("xuyu.presence.scheduleOn.f1", "0");
    chatApiMock.init.mockResolvedValue(
      baseInit({ remark: "苏老师", wakeStart: "00:00", wakeEnd: "00:00" }),
    );
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const topbar = await screen.findByTestId("chat-topbar-friend");
    expect(topbar.textContent).toContain("苏老师");
    expect(topbar.textContent).not.toContain("小雨");
    expect(topbar.textContent).not.toContain("清醒");
    expect(topbar.textContent).not.toContain("休息");
    expect(topbar.textContent).not.toContain("mock-model");
    expect(topbar.querySelector("img")).toBeNull();
    // 关作息：即使时段外也恒绿点
    expect(screen.getByTestId("chat-status-dot").className).toContain("status-dot--ok");
    fireEvent.click(topbar);
    expect(navigate).toHaveBeenCalledWith("/friend/f1");
  });

  it("头像双击拍一拍（后缀生效不跳转），单击等 280ms 进详情（1.0.19 恢复）", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ patSuffix: "的脑袋" }));
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "在吗" })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const avatar = await screen.findByTestId("msg-avatar-a1");
    expect(avatar.getAttribute("aria-label")).toContain("双击拍一拍");
    vi.useFakeTimers();
    try {
      fireEvent.click(avatar);
      fireEvent.click(avatar); // 280ms 内第二下 → 拍一拍，不跳转
      expect(screen.getByTestId("msg-pat").textContent).toBe("你拍了拍小雨的脑袋");
      act(() => { vi.advanceTimersByTime(400); });
      expect(navigate).not.toHaveBeenCalledWith("/friend/f1");
      fireEvent.click(avatar); // 单击：280ms 内不跳转，超时才进详情
      act(() => { vi.advanceTimersByTime(279); });
      expect(navigate).not.toHaveBeenCalledWith("/friend/f1");
      act(() => { vi.advanceTimersByTime(1); });
      expect(navigate).toHaveBeenCalledWith("/friend/f1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("拍一拍空后缀只显示名字（不拼默认词）", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "在吗" })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const avatar = await screen.findByTestId("msg-avatar-a1");
    fireEvent.click(avatar);
    fireEvent.click(avatar);
    expect(screen.getByTestId("msg-pat").textContent).toBe("你拍了拍小雨");
  });

  it("长按 450ms 开菜单并清选区，空消息预览兜底（1.0.16 长按修复）", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "   " })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const msg = await screen.findByTestId("msg-a1");
    expect(msg.className).toContain("msg-row--no-select");
    const removeAllRanges = vi.fn();
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({ removeAllRanges } as unknown as Selection);
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(msg, { clientX: 10, clientY: 10 });
      expect(removeAllRanges).toHaveBeenCalled(); // onPointerDown 即清
      act(() => { vi.advanceTimersByTime(449); });
      expect(screen.queryByTestId("msg-action-quote")).toBeNull();
      act(() => { vi.advanceTimersByTime(1); }); // 450ms 触发
      expect(screen.getByTestId("msg-action-quote")).toBeTruthy();
      expect(document.querySelector(".chat-menu-preview")?.textContent).toBe("（空消息）");
      expect(removeAllRanges.mock.calls.length).toBeGreaterThanOrEqual(2); // 触发时再清
    } finally {
      vi.useRealTimers();
      selSpy.mockRestore();
    }
  });

  it("气泡内引用块显示引用名与原文可点；原消息缺失变墓碑不可点", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "a1", content: "一起去海边看日出", createdAt: 1, rowId: 1 }),
      row({
        id: "u1",
        role: "user",
        content: "好啊",
        createdAt: 2,
        rowId: 2,
        meta: JSON.stringify({ quote: "一起去海边看日出" }),
      }),
      row({
        id: "u2",
        role: "user",
        content: "那条呢",
        createdAt: 3,
        rowId: 3,
        meta: JSON.stringify({ quote: "已被删掉的话" }),
      }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const quoteBlock = await screen.findByTestId("msg-quote-u1");
    expect(quoteBlock.tagName).toBe("BUTTON");
    expect(quoteBlock.textContent).toContain("小雨");
    expect(quoteBlock.textContent).toContain("一起去海边看日出");
    fireEvent.click(quoteBlock); // 跳原消息并高亮（jsdom 无滚动实现，不断言滚动）
    await waitFor(() =>
      expect(screen.getByTestId("msg-a1").className).toContain("msg-anchored"),
    );
    const tombstone = screen.getByTestId("msg-quote-u2");
    expect(tombstone.textContent).toContain("原消息已删除");
    fireEvent.click(tombstone); // 墓碑点按只提示不跳转
    await waitFor(() => expect(screen.getByTestId("chat-toast").textContent).toContain("原消息已删除"));
  });

  it("作息开+休息中+不回：发送被前端拦截；关作息后子设置收起且可发送", async () => {
    // wakeStart=wakeEnd → 恒不在清醒时段内（休息中）
    chatApiMock.init.mockResolvedValue(baseInit({ wakeStart: "00:00", wakeEnd: "00:00" }));
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    expect(screen.getByTestId("chat-status-dot").className).not.toContain("status-dot--ok");
    // 聊天设置里选「不回，等在线」
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-rest-mode-offline"));
    fireEvent.click(screen.getByText("关闭"));
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "在吗" } });
    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() =>
      expect(screen.getByTestId("chat-toast").textContent).toContain("未发送"),
    );
    expect(chatApiMock.send).not.toHaveBeenCalled();
    // 关作息总开关：子设置收起、恒绿点、恢复发送
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-schedule-toggle"));
    await waitFor(() => expect(screen.queryByTestId("chat-rest-modes")).toBeNull());
    fireEvent.click(screen.getByText("关闭"));
    expect(screen.getByTestId("chat-status-dot").className).toContain("status-dot--ok");
    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() => expect(chatApiMock.send).toHaveBeenCalledWith("f1", "在吗", undefined, null, null));
  });

  it("插件宿主四挂点就位：chat.attach/chat.emoji/message.actions/chat.settings", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "在吗" })]);
    const { container } = render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    // 定版位置：chat.attach 在附件面板网格内，chat.emoji 在表情面板表情包段内
    fireEvent.click(screen.getByTestId("chat-attach"));
    await screen.findByTestId("attach-panel");
    expect(container.querySelector('[data-plugin-slot="chat.attach"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId("chat-emoji"));
    fireEvent.click(await screen.findByTestId("emoji-tab-packs"));
    expect(await screen.findByTestId("plugin-slot-empty-chat.emoji")).toBeTruthy();
    fireEvent.click(screen.getByTestId("msg-menu-a1"));
    await screen.findByTestId("msg-action-quote");
    expect(container.querySelector('[data-plugin-slot="message.actions"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId("msg-action-quote")); // 关菜单并设引用
    expect(screen.getByTestId("chat-quote-bar").textContent).toContain("引用 小雨：");
    fireEvent.click(screen.getByTestId("chat-more"));
    await screen.findByTestId("chat-schedule-toggle");
    expect(container.querySelector('[data-plugin-slot="chat.settings"]')).toBeTruthy();
    // 聊天设置内无拍一拍后缀入口（后缀在朋友详情/编辑资料设置）；提示词包在高级区默认折叠
    expect(screen.queryByTestId("chat-pat-suffix")).toBeNull();
    expect(screen.queryByTestId("chat-setting-packs")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-settings-advanced-toggle"));
    expect(await screen.findByTestId("chat-setting-packs")).toBeTruthy();
  });
});

describe("定版收口：上限/阈值/面板/抽屉/语音/自己头像", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "m1", friendId: "f1", conversationId: "c1", role: "assistant", content: "你好",
    contentType: "text", status: "done", replyGroupId: null, usageInput: null,
    usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null,
    createdAt: 1, rowId: 1, ...over,
  });
  beforeEach(() => {
    localStorage.clear();
    chatApiMock.init.mockResolvedValue(baseInit());
    chatApiMock.messages.mockResolvedValue([]);
    chatApiMock.send.mockResolvedValue(undefined);
    pluginApiMock.list.mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("上下文阈值严格 >70 黄 >90 红", () => {
    expect(contextLevel(70, 100)).toBe("normal");
    expect(contextLevel(71, 100)).toBe("warn");
    expect(contextLevel(90, 100)).toBe("warn");
    expect(contextLevel(91, 100)).toBe("danger");
    expect(contextLevel(null, 100)).toBe("normal");
  });

  it("消息上限 2000 字：超限截断并显示计数", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const input = await screen.findByTestId("chat-input");
    expect(input.getAttribute("maxlength")).toBe(String(MAX_MESSAGE_CHARS));
    fireEvent.change(input, { target: { value: "字".repeat(2100) } });
    await waitFor(() => expect((input as HTMLTextAreaElement).value.length).toBe(2000));
    expect(screen.getByTestId("chat-char-count").textContent).toContain("2000 / 2000");
  });

  it("表情面板两段切换+底部临时芯片行；表情包区含内置包点选发送", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    fireEvent.click(screen.getByTestId("chat-emoji"));
    expect(await screen.findByTestId("emoji-tab-default")).toBeTruthy();
    expect(screen.getByTestId("emoji-tab-packs")).toBeTruthy();
    expect(screen.queryByTestId("chat-prompt-chips")).toBeNull(); // 芯片收折叠
    fireEvent.click(screen.getByTestId("chat-prompt-chips-toggle"));
    expect(screen.getByTestId("chat-prompt-chips").textContent).toContain("临时提示词 · 仅本次");
    fireEvent.click(screen.getByTestId("emoji-tab-packs"));
    // 内置表情包（60 个 GIF）常驻表情包区，插件包为空时仅底部提示
    const builtin = await screen.findByTestId("emoji-pack-builtin");
    expect(builtin.querySelectorAll("button").length).toBe(60);
    expect(await screen.findByTestId("plugin-slot-empty-chat.emoji")).toBeTruthy();
    // 点选内置表情走 sendEmoji（表情消息），不写入文本输入框
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["gif"], { type: "image/gif" })),
    });
    vi.stubGlobal("fetch", fetchMock);
    fireEvent.click(builtin.querySelector("button") as HTMLElement);
    await waitFor(() => expect(pluginApiMock.sendEmoji).toHaveBeenCalled());
    const [, dataUrl] = pluginApiMock.sendEmoji.mock.calls.at(-1) as [string, string];
    expect(dataUrl.startsWith("data:image/gif")).toBe(true);
    expect((screen.getByTestId("chat-input") as HTMLTextAreaElement).value).toBe("");
    vi.unstubAllGlobals();
  });

  it("附件面板：图片/拍照/文件/语音可用，位置/名片/压缩入口已删", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    fireEvent.click(screen.getByTestId("chat-attach"));
    expect(await screen.findByTestId("attach-panel")).toBeTruthy();
    expect(screen.getByTestId("attach-image")).toBeEnabled();
    expect(screen.getByTestId("attach-camera")).toBeEnabled();
    expect(screen.getByTestId("attach-file")).toBeEnabled();
    expect(screen.queryByTestId("attach-location")).toBeNull();
    expect(screen.queryByTestId("attach-friend-card")).toBeNull();
    expect(screen.queryByTestId("attach-compress")).toBeNull();
    expect(screen.queryByTestId("attach-packs")).toBeNull();
    fireEvent.click(screen.getByTestId("attach-voice"));
    await waitFor(() => expect(screen.getByTestId("chat-toast").textContent).toContain("不支持录音"));
  });

  it("气泡本轮用量可点开明细；上下文明细分层缺字段诚实标注", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "a1", usageInput: 12480, usageOutput: 386, usageTotal: 12866, usageSource: "api", model: "mock-model" }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    fireEvent.click(await screen.findByTestId("msg-usage-a1"));
    const detail = await screen.findByTestId("turn-usage-detail");
    expect(detail.textContent).toContain("12.2K"); // 1.0.14：1024 进制（12480/1024≈12.2K）
    expect(detail.textContent).not.toContain("其中思考"); // 1.0.13：假字段已删
    expect(detail.textContent).not.toContain("缓存命中"); // 无 cached 时不显示该行
    fireEvent.click(screen.getByText("关闭"));
    fireEvent.click(screen.getByTestId("chat-context-bar"));
    const ctx = await screen.findByTestId("usage-detail");
    expect(ctx.textContent).toContain("总数（上轮输入，真实用量）");
    expect(ctx.textContent).not.toContain("本轮输入"); // 1.0.18 明细无本轮行
    expect(document.body.textContent).not.toContain("本对话累计");
    const layers = await screen.findByTestId("usage-layers"); // 历史详情直接展开
    await waitFor(() => expect(layers.textContent).toContain("人设与世界设定（估算，含已启用提示词包）：300 Token"));
    expect(layers.textContent).toContain("记忆注入（估算，上限 600");
    expect(layers.textContent).toContain("对话历史与摘要（估算，与发送同窗口）：800 Token");
  });

  it("聊天设置含记忆/查找/重新生成/清空，提示词包收高级；记忆抽屉诚实标注后端缺口", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    fireEvent.click(screen.getByTestId("chat-more"));
    expect(await screen.findByTestId("chat-setting-memory")).toBeTruthy();
    expect(screen.queryByTestId("chat-setting-packs")).toBeNull(); // 高级默认折叠
    fireEvent.click(screen.getByTestId("chat-settings-advanced-toggle"));
    expect(await screen.findByTestId("chat-setting-packs")).toBeTruthy();
    expect(screen.getByTestId("chat-setting-search")).toBeTruthy();
    expect(screen.getByTestId("chat-regenerate")).toBeTruthy();
    expect(screen.getByTestId("chat-clear-open")).toBeTruthy();
    fireEvent.click(screen.getByTestId("chat-setting-memory"));
    const mem = await screen.findByTestId("memory-detail");
    expect(mem.textContent).toContain("核心锚点");
    expect(await screen.findByTestId("memory-anchor-ops")).toBeTruthy();
  });

  it("查找只搜当前朋友，点结果定位；清空走 conversationClear", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "去海边看日出" })]);
    socialApiMock.searchAll.mockResolvedValue({
      friends: [],
      messages: [
        { friendId: "f1", friendName: "小雨", avatar: null, messageId: "a1", snippet: "去海边看日出", createdAt: 1 },
        { friendId: "other", friendName: "别人", avatar: null, messageId: "x1", snippet: "去海边", createdAt: 1 },
      ],
    });
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a1");
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-setting-search"));
    // 实时过滤：输入即搜，不点「查找」
    fireEvent.change(await screen.findByTestId("chat-search-input"), { target: { value: "海边" } });
    expect(await screen.findByTestId("chat-search-hit-a1")).toBeTruthy();
    expect(screen.queryByTestId("chat-search-hit-x1")).toBeNull();
    fireEvent.click(screen.getByTestId("chat-search-hit-a1"));
    await waitFor(() => expect(screen.getByTestId("msg-a1").className).toContain("msg-anchored"));
    // 清空
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-clear-open"));
    fireEvent.pointerDown(await screen.findByTestId("chat-clear-confirm")); // 长按门控
    await waitFor(() => expect(socialApiMock.conversationClear).toHaveBeenCalledWith("f1"), { timeout: 3000 });
  });

  it("自己头像双击拍自己（me.pat_suffix 生效），单击等 280ms 进我的", async () => {
    apiMock.settingGet.mockImplementation(async (key: string) => (key === "me.pat_suffix" ? "的肩膀" : null));
    chatApiMock.messages.mockResolvedValue([row({ id: "u1", role: "user", content: "在吗" })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const avatar = await screen.findByTestId("msg-avatar-u1");
    await waitFor(() => expect(apiMock.settingGet).toHaveBeenCalledWith("me.pat_suffix"));
    await act(async () => {}); // 等 me.pat_suffix 落 state 再双击
    expect(avatar.getAttribute("aria-label")).toContain("双击拍一拍自己");
    vi.useFakeTimers();
    try {
      fireEvent.click(avatar);
      fireEvent.click(avatar);
      expect(screen.getByTestId("msg-pat").textContent).toBe("你拍了拍自己的肩膀");
      act(() => { vi.advanceTimersByTime(400); });
      expect(navigate).not.toHaveBeenCalledWith("/me");
      fireEvent.click(avatar);
      act(() => { vi.advanceTimersByTime(280); });
      expect(navigate).toHaveBeenCalledWith("/me");
    } finally {
      vi.useRealTimers();
      apiMock.settingGet.mockResolvedValue(null);
    }
  });

  it("空态有下一步指引", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    expect((await screen.findByTestId("chat-empty-greeting")).textContent).toContain("打个招呼");
  });
});

describe("批次A定版：存量名片渲染/重发仅自己/日分隔/附件去小字/芯片开关", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "m1", friendId: "f1", conversationId: "c1", role: "assistant", content: "你好",
    contentType: "text", status: "done", replyGroupId: null, usageInput: null,
    usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null,
    createdAt: Date.now(), rowId: 1, ...over,
  });
  beforeEach(() => {
    localStorage.clear();
    chatApiMock.init.mockResolvedValue(baseInit());
    chatApiMock.messages.mockResolvedValue([]);
    chatApiMock.send.mockResolvedValue(undefined);
    pluginApiMock.list.mockResolvedValue([]);
    pluginApiMock.promptEntries.mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("朋友名片入口已删，存量名片气泡仍渲染，附件面板无小字", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "c1", role: "user", content: "[朋友名片] 小雨", rowId: 1 }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    expect(await screen.findByTestId("friend-card-c1")).toBeTruthy(); // 存量渲染保留
    fireEvent.click(screen.getByTestId("chat-attach"));
    const panel = await screen.findByTestId("attach-panel");
    expect(panel.querySelectorAll("small")).toHaveLength(0);
    expect(screen.queryByTestId("attach-friend-card")).toBeNull();
    expect(chatApiMock.send).not.toHaveBeenCalled();
  });

  it("新建提示词包默认仅当前朋友，内容只显字数不显估算 Token", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-settings-advanced-toggle"));
    fireEvent.click(await screen.findByTestId("chat-setting-packs"));
    fireEvent.click(await screen.findByTestId("db-pack-new"));
    expect((await screen.findByTestId("db-pack-scope")).textContent).toContain("仅本朋友");
    fireEvent.change(screen.getByTestId("db-pack-content"), { target: { value: "字".repeat(1900) } });
    const count = screen.getByTestId("db-pack-char-count");
    expect(count.textContent).toContain("1900 / 2000 字");
    expect(count.textContent).toContain("偏长");
    expect(count.textContent).not.toContain("Token");
    expect(screen.queryByTestId("packs-go-plugins")).toBeNull();
  });

  it("重新发送仅自己消息：自己可重发，对方菜单无此项", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "a1", content: "对方的话", rowId: 1 }),
      row({ id: "u1", role: "user", content: "我的话", rowId: 2 }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-u1");
    fireEvent.click(screen.getByTestId("msg-menu-a1"));
    await screen.findByTestId("msg-action-quote");
    expect(screen.queryByTestId("msg-action-retry")).toBeNull();
    fireEvent.click(screen.getByTestId("msg-action-quote"));
    fireEvent.click(screen.getByTestId("msg-menu-u1"));
    fireEvent.click(await screen.findByTestId("msg-action-retry"));
    await waitFor(() =>
      expect(chatApiMock.send).toHaveBeenCalledWith("f1", "我的话", undefined, null, null),
    );
  });

  it("日分隔按自然日：昨天/今天各一条，同日不重复", async () => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0).getTime();
    const yesterday = today - 86400000;
    chatApiMock.messages.mockResolvedValue([
      row({ id: "y1", content: "昨天的", createdAt: yesterday, rowId: 1 }),
      row({ id: "t1", content: "今天一", createdAt: today, rowId: 2 }),
      row({ id: "t2", role: "user", content: "今天二", createdAt: today + 3600000, rowId: 3 }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    expect((await screen.findByTestId("chat-daysep-y1")).textContent).toContain("昨天");
    expect(screen.getByTestId("chat-daysep-t1").textContent).toContain("今天");
    expect(screen.queryByTestId("chat-daysep-t2")).toBeNull();
  });

  it("临时提示词芯片开关态：点选插入+aria-pressed，再点移除", async () => {
    pluginApiMock.list.mockResolvedValue([
      { id: "pk1", name: "语气包", kind: "prompt", enabled: true, scope: "global" },
    ]);
    pluginApiMock.promptEntries.mockResolvedValue([["温柔一点", "（请温柔一点）"]]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    fireEvent.click(screen.getByTestId("chat-emoji"));
    fireEvent.click(await screen.findByTestId("chat-prompt-chips-toggle"));
    const chip = await screen.findByTestId("prompt-chip-0");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByTestId("chat-input") as HTMLTextAreaElement).value).toContain("请温柔一点");
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByTestId("chat-input") as HTMLTextAreaElement).value).not.toContain("请温柔一点");
  });
});

describe("附件气泡专用渲染（voice/image/file/location）", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "m1", friendId: "f1", conversationId: "c1", role: "user", content: "你好",
    contentType: "text", status: "done", replyGroupId: null, usageInput: null,
    usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null,
    createdAt: Date.now(), rowId: 1, ...over,
  });
  beforeEach(() => {
    localStorage.clear();
    chatApiMock.init.mockResolvedValue(baseInit());
    pluginApiMock.list.mockResolvedValue([]);
    pluginApiMock.promptEntries.mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("语音气泡用 .msg-bubble--voice + 时长，图片/文件/位置各专用渲染", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "v1", content: "data:audio/webm;base64,AAAA", contentType: "voice", rowId: 1,
        meta: JSON.stringify({ attach: { kind: "voice", durationSecs: 6 } }) }),
      row({ id: "i1", content: "data:image/png;base64,AAAA", contentType: "image", rowId: 2,
        meta: JSON.stringify({ attach: { kind: "image" } }) }),
      row({ id: "f1x", content: "[文件] 报告.pdf", rowId: 3,
        meta: JSON.stringify({ attach: { kind: "file", name: "报告.pdf", size: 204800 } }) }),
      row({ id: "l1", content: "[位置] 西湖断桥", rowId: 4,
        meta: JSON.stringify({ attach: { kind: "location", name: "西湖断桥" } }) }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const voice = await screen.findByTestId("voice-v1");
    expect(voice.className).toContain("msg-bubble--voice");
    expect(voice.textContent).toContain("0:06");
    expect(screen.getByTestId("image-i1").querySelector("img")).toBeTruthy();
    expect(screen.getByTestId("file-f1x").textContent).toContain("报告.pdf");
    expect(screen.getByTestId("file-f1x").textContent).toContain("200 KB");
    expect(screen.getByTestId("location-l1").textContent).toContain("西湖断桥");
    // data URL 不上屏
    expect(document.body.textContent).not.toContain("base64");
  });
});

describe("1.0.18 模块B（聊天逻辑）", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "你好",
    contentType: "text", status: "done", replyGroupId: "g1", usageInput: null,
    usageOutput: null, usageTotal: null, usageSource: null, model: "mock-model",
    meta: null, createdAt: 1, rowId: 1, ...over,
  });
  beforeEach(() => {
    localStorage.clear();
    chatApiMock.init.mockResolvedValue(baseInit());
    chatApiMock.messages.mockResolvedValue([]);
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("发过但服务商未返回 usage：不显示假文案「发送后显示」", async () => {
    chatApiMock.messages.mockResolvedValue([row({})]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a1");
    const bar = screen.getByTestId("chat-context-bar");
    expect(bar.textContent).toContain("服务商未返回用量");
    expect(bar.textContent).not.toContain("发送后显示");
  });

  it("已停止未返回用量单独文案；其他角色的行不串占用", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "other", friendId: "f2", usageInput: 9999, usageOutput: 1, usageTotal: 10000 }),
      row({ id: "a1", status: "stopped", createdAt: 2, rowId: 2 }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a1");
    const bar = screen.getByTestId("chat-context-bar");
    expect(bar.textContent).toContain("已停止，未返回用量");
    expect(bar.textContent).not.toContain("9.8K");
  });

  it("窗口未保存时内置标注表兜底并标来源", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ model: "gpt-4o", contextWindow: null }));
    chatApiMock.messages.mockResolvedValue([row({ usageInput: 1280, usageOutput: 20, usageTotal: 1300 })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a1");
    expect(screen.getByTestId("chat-context-bar").textContent).toContain("窗口 125K");
    fireEvent.click(screen.getByTestId("chat-context-bar"));
    const detail = await screen.findByTestId("usage-detail");
    expect(detail.textContent).toContain("内置标注表");
  });

  it("存量长文分条组合并单气泡，Markdown 不露符号，长按预览剥离、复制原文", async () => {
    const part1 = "# 标题\n**要点**先说。\n---\n";
    const part2 = "- 第一项\n- 第二项\n结论在这里。";
    chatApiMock.messages.mockResolvedValue([
      row({ id: "a1", content: part1, createdAt: 1, rowId: 1 }),
      row({ id: "a2", content: part2, createdAt: 2, rowId: 2 }),
    ]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const merged = await screen.findByTestId("msg-a1");
    expect(screen.queryByTestId("msg-a2")).toBeNull(); // 单气泡
    expect(merged.textContent).toContain("标题");
    expect(merged.textContent).toContain("要点");
    expect(merged.textContent).not.toContain("**");
    expect(merged.textContent).not.toContain("---");
    expect(merged.textContent).not.toContain("#");
    fireEvent.click(screen.getByTestId("msg-menu-a1"));
    await screen.findByTestId("msg-action-copy");
    const preview = document.querySelector(".chat-menu-preview");
    expect(preview?.textContent).toContain("标题");
    expect(preview?.textContent).not.toContain("**");
    fireEvent.click(screen.getByTestId("msg-action-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(part1 + part2)); // 复制原文
  });

  it("短闲聊分条组保持逐条气泡", async () => {
    chatApiMock.messages.mockResolvedValue([
      row({ id: "a1", content: "好呀。", createdAt: 1, rowId: 1 }),
      row({ id: "a2", content: "那就这么定了！", createdAt: 2, rowId: 2 }),
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    expect(await screen.findByTestId("msg-a1")).toBeTruthy();
    expect(screen.getByTestId("msg-a2")).toBeTruthy();
  });
});
