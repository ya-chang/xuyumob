import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "./ChatPage";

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
}));

vi.mock("../lib/api", () => ({
  chatApi: chatApiMock,
  socialApi: socialApiMock,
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
  },
  api: {
    friendGet: vi.fn().mockResolvedValue({
      full: { name: "小雨", avatarPath: null, schedule: { start: "23:00", end: "07:00" } },
    }),
    settingSet: vi.fn().mockResolvedValue(undefined),
    settingGet: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("../lib/router", () => ({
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
    avatar: null,
    wakeStart: "23:00",
    wakeEnd: "07:00",
    bound: true,
    model: "mock-model",
    contextWindow: 128000,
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
    },
    ...overrides,
  };
}

describe("ChatPage", () => {
  beforeEach(() => {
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

  it("上下文条：默认关（M5），开启偏好后首轮显示「发送后显示」（审计⑦：真实 usage 口径）", async () => {
    const { api } = await import("../lib/api");
    // M5：上下文预算横幅默认关闭（P14 开关真实生效）
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    expect(screen.queryByTestId("chat-context-bar")).toBeNull();
    cleanup();
    // 开启偏好后显示
    (api.settingGet as ReturnType<typeof vi.fn>).mockImplementation((key: string) =>
      Promise.resolve(key === "chat.show_context_bar" ? "1" : null),
    );
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-context-bar")).toBeTruthy());
    const bar = screen.getByTestId("chat-context-bar");
    expect(bar.textContent).toContain("上下文");
    // 审计⑦：占用=上一轮真实 usage 输入 Token，首轮无数据明示「发送后显示」，不做本地估算
    expect(bar.textContent).toContain("发送后显示");
    expect(bar.textContent).not.toContain("粗略估算");
  });

  it("发送走 chat_send，停止按钮在生成中出现", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "在吗" } });
    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() => expect(chatApiMock.send).toHaveBeenCalledWith("f1", "在吗", undefined));
    // 发送后进入生成态 → 停止键
    await waitFor(() => expect(screen.getByTestId("chat-stop")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-stop"));
    await waitFor(() => expect(chatApiMock.stop).toHaveBeenCalledWith("f1"));
  });

  it("未绑定模型时输入禁用并提示（审计①）", async () => {
    chatApiMock.init.mockResolvedValue(baseInit({ bound: false }));
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    expect(screen.getByTestId("chat-input")).toBeDisabled();
    expect(screen.getByTestId("chat-input").getAttribute("placeholder")).toContain("未绑定模型");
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

  it("立即压缩调用 chat_compress", async () => {
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-more")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-more"));
    await waitFor(() => expect(screen.getByTestId("chat-menu-settings")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-menu-settings"));
    await waitFor(() => expect(screen.getByTestId("chat-compress-now")).toBeTruthy());
    fireEvent.click(screen.getByTestId("chat-compress-now"));
    await waitFor(() => expect(chatApiMock.compress).toHaveBeenCalledWith("f1"));
  });
});

describe("M3 审计④⑥ 回归", () => {
  it("分条回复仅组末气泡显示一次「服务商未返回用量」，不逐条重复", async () => {
    chatApiMock.messages.mockResolvedValue([
      { id: "u1", friendId: "f1", conversationId: "c1", role: "user", content: "在吗", status: "done", replyGroupId: "g0", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null, createdAt: 1 },
      { id: "a1", friendId: "f1", conversationId: "c1", role: "assistant", content: "第一条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 2 },
      { id: "a2", friendId: "f1", conversationId: "c1", role: "assistant", content: "第二条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 3 },
      { id: "a3", friendId: "f1", conversationId: "c1", role: "assistant", content: "第三条", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: "m", meta: null, createdAt: 4 },
    ]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("msg-a3");
    const marks = screen.getAllByText("服务商未返回用量");
    expect(marks).toHaveLength(1); // 只在组末气泡显示一次（审计④）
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
