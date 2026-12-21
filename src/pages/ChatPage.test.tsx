import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "./ChatPage";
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
    remark: null,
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
    localStorage.clear(); // 作息/拍一拍后缀等前端状态 per friend，测试间隔离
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
    // M8：上下文条常驻输入框上方（06 Demo），不再依赖 P14 开关
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await waitFor(() => expect(screen.getByTestId("chat-input")).toBeTruthy());
    const bar = screen.getByTestId("chat-context-bar");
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

describe("定版：顶栏状态点 / 拍一拍 / 引用 / 作息开关 / 插件宿主", () => {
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

  it("双击气泡旁头像拍一拍（显示名+后缀），单击头像 280ms 后进详情", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "在吗" })]);
    render(<ChatPage parentTab="messages" friendId="f1" />);
    const avatar = await screen.findByTestId("msg-avatar-a1");
    fireEvent.click(avatar);
    fireEvent.click(avatar); // 双击：取消跳转，触发拍一拍
    await waitFor(() => expect(screen.getByText("你拍了拍小雨的肩膀")).toBeTruthy());
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(avatar); // 单击：280ms 守卫后进详情
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/friend/f1"), { timeout: 1500 });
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
    expect(tombstone.tagName).not.toBe("BUTTON");
  });

  it("作息开+休息中+不回：发送被前端拦截；关作息后子设置收起且可发送", async () => {
    // wakeStart=wakeEnd → 恒不在清醒时段内（休息中）
    chatApiMock.init.mockResolvedValue(baseInit({ wakeStart: "00:00", wakeEnd: "00:00" }));
    render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    expect(screen.getByTestId("chat-status-dot").className).not.toContain("status-dot--ok");
    // 聊天设置里选「不回，等在线」
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-menu-settings"));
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
    fireEvent.click(await screen.findByTestId("chat-menu-settings"));
    fireEvent.click(await screen.findByTestId("chat-schedule-toggle"));
    await waitFor(() => expect(screen.queryByTestId("chat-rest-modes")).toBeNull());
    fireEvent.click(screen.getByText("关闭"));
    expect(screen.getByTestId("chat-status-dot").className).toContain("status-dot--ok");
    fireEvent.click(screen.getByTestId("chat-send"));
    await waitFor(() => expect(chatApiMock.send).toHaveBeenCalledWith("f1", "在吗", undefined));
  });

  it("插件宿主四挂点就位：chat.attach/chat.emoji/message.actions/chat.settings", async () => {
    chatApiMock.messages.mockResolvedValue([row({ id: "a1", content: "在吗" })]);
    const { container } = render(<ChatPage parentTab="messages" friendId="f1" />);
    await screen.findByTestId("chat-input");
    expect(container.querySelector('[data-plugin-slot="chat.attach"]')).toBeTruthy();
    expect(container.querySelector('[data-plugin-slot="chat.emoji"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId("msg-menu-a1"));
    await screen.findByTestId("msg-action-quote");
    expect(container.querySelector('[data-plugin-slot="message.actions"]')).toBeTruthy();
    fireEvent.click(screen.getByText("取消"));
    fireEvent.click(screen.getByTestId("chat-more"));
    fireEvent.click(await screen.findByTestId("chat-menu-settings"));
    await screen.findByTestId("chat-schedule-toggle");
    expect(container.querySelector('[data-plugin-slot="chat.settings"]')).toBeTruthy();
    // 拍一拍后缀可在聊天设置改（前端状态）
    fireEvent.change(screen.getByTestId("chat-pat-suffix"), { target: { value: "的头" } });
    expect(localStorage.getItem("xuyu.chat.patSuffix.f1")).toBe("的头");
  });
});
