import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { api } from "./lib/api";
import { SECONDARY_ROUTES, initRouter, resetRouterForTests } from "./lib/router";

// jsdom 无 Tauri 运行时：统一 mock 业务 API，避免组件 useEffect 里的真实 invoke 造成未处理拒绝。
vi.mock("./lib/api", () => {
  const ok = (value: unknown) => vi.fn(() => Promise.resolve(value));
  return {
    onChatEvent: () => Promise.resolve(() => undefined),
    onBackupProgress: () => Promise.resolve(() => undefined),
    onBackupImportProgress: () => Promise.resolve(() => undefined),
    uploadBackupFile: () => Promise.resolve("upload-test"),
    // 1.0.21 三项可调常量/解析（页面 import，mock 须齐全）
    MEMORY_TOKEN_BUDGET_DEFAULT: 600,
    MEMORY_TOKEN_BUDGET_MIN: 200,
    MEMORY_TOKEN_BUDGET_MAX: 2000,
    MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT: 200,
    MEMORY_SUMMARY_TOKEN_BUDGET_MIN: 0,
    MEMORY_SUMMARY_TOKEN_BUDGET_MAX: 1000,
    MEMORY_SUMMARY_TOKEN_BUDGET: 200,
    RECENT_ROUNDS_DEFAULT: 15,
    RECENT_ROUNDS_MIN: 5,
    RECENT_ROUNDS_MAX: 100,
    MEMORY_INJECT_CAP: 600,
    parseMemoryTokenBudget: (raw: string | null | undefined) => {
      const n = raw == null ? NaN : Number(raw);
      return Number.isFinite(n) ? Math.min(2000, Math.max(200, n)) : 600;
    },
    parseSummaryTokenBudget: (raw: string | null | undefined) => {
      const n = raw == null ? NaN : Number(raw);
      return Number.isFinite(n) ? Math.min(1000, Math.max(0, n)) : 200;
    },
    parseRecentRounds: (raw: string | null | undefined) => {
      const n = raw == null ? NaN : Number(raw);
      return Number.isFinite(n) ? Math.min(100, Math.max(5, n)) : 15;
    },
    // M5 修复轮 P1-24：坏库自愈提示依赖
    dbStatus: () =>
      Promise.resolve({
        schemaVersion: 1,
        tableCount: 1,
        businessTableCount: 1,
        ftsEnabled: true,
        journalMode: "wal",
        dbBytes: 0,
        recovery: null as string | null,
      }),
    roughTokens: (s: string) => Math.ceil(s.length / 2),
    SETTING_KEYS: {
      maxOutputTokens: "chat.max_output_tokens",
      dailyWarnTokens: "budget.daily_warn_tokens",
      compressPct: "memory.compress_pct",
      summaryMode: "memory.summary_mode",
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
      showTokenUsage: "chat.show_token_usage",
      showThinking: "chat.show_thinking",
      memoryTokenBudget: "memory.token_budget",
      summaryTokenBudget: "memory.summary_token_budget",
      recentRounds: "chat.recent_rounds",
    },
    // M4 审计①/②/④：新 API mock（theme/设置页/聊天页依赖）
    appApi: {
      lockSetConfig: ok({ ok: true }),
      lockAuth: ok({ ok: true }),
      notifyPost: ok({ sent: false }),
      notifyRequest: ok({ granted: false }),
      notifyGranted: ok({ granted: true }),
    },
    appInfo: ok(null),
    systemSetAppearance: ok(undefined),
    themeBgSave: ok(""),
    themeBgRemove: ok(undefined),
    // P13 数据备份 / T3A 桌面互通（M4）
    backupApi: {
      stats: ok({ friendCount: 1, messageCount: 2, momentCount: 0, totalBytes: 1024, lastBackupAt: 0 }),
      exportZip: ok({ b64: "", fileName: "x.zip", savedPath: "/tmp/x.zip", sizeBytes: 0 }),
      preview: ok(null),
      importZip: ok({ imported: {}, mode: "merge", snapshotPath: "/tmp/snap", migratedFrom: null }),
      autoRun: ok(null),
      snapshotList: ok([]),
      rollback: ok({ imported: {}, mode: "overwrite", snapshotPath: "/tmp/snap", migratedFrom: null }),
      previewUpload: ok(null),
      importUpload: ok({ imported: {}, mode: "merge", snapshotPath: "/tmp/snap", migratedFrom: null, fileErrors: [] }),
      abortUpload: ok(undefined),
    },
    desktopApi: {
      preview: ok(null),
      importZip: ok({ imported: {}, mode: "merge", snapshotPath: "/tmp/snap", migratedFrom: null }),
      exportZip: ok({ b64: "", fileName: "d.zip", savedPath: "/tmp/d.zip", sizeBytes: 0 }),
    },
    playNotifySound: ok(true),
    inQuietHours: () => false,
    DEFAULT_BUDGET: {
      maxOutputTokens: "1024",
      dailyWarnTokens: "200000",
      compressPct: "70",
      summaryMode: "auto",
    },
    api: {
      friendList: ok([]),
      friendGet: ok(null),
      friendDelete: ok(undefined),
      providerList: ok([]),
      providerTest: ok({ ok: true, models: [] }),
      friendBindModel: ok(undefined),
      settingSet: ok(undefined),
      settingGet: vi.fn(async (k: string) => (k === "app.language" ? "zh-CN" : null)),
    },
    socialApi: {
      conversationList: ok([]),
      conversationSetFlags: ok(undefined),
      conversationMarkRead: ok(undefined),
      conversationSetDraft: ok(undefined),
      conversationClear: ok(undefined),
      searchAll: ok({ friends: [], messages: [], moments: [], truncated: false }),
      messageFriend: ok(null),
      momentList: ok([]),
      momentGet: ok(null),
      momentSave: ok(undefined),
      momentDelete: ok(undefined),
      momentCount: ok(0),
      relationStats: ok(null),
      globalStats: ok(null),
      meProfileGet: ok(null),
      meProfileSet: ok(undefined),
    },
    // M9 后端补齐轮：记忆/用量/提示词包/分组/动态互动/预算/附件/单朋友包 mock
    m9Api: {
      memoryStats: ok({ anchorCount: 0, activeCount: 0, ephemeralCount: 0, summaryCount: 0, lastInjectTokens: 0 }),
      memoryEntries: ok([]),
      memoryAnchorAdd: ok("m1"),
      memoryAnchorDelete: ok(true),
      memoryAnchorClear: ok(0),
      contextUsage: ok({ personaTokens: 0, memoryTokens: 0, historyTokens: 0, thinkingTokens: 0, totalTokens: 0, contextWindow: 128000 }),
      promptPackList: ok([]),
      promptPackSave: ok("p1"),
      promptPackDelete: ok(true),
      promptPackReorder: ok(undefined),
      promptPackSetEnabled: ok(true),
      groupList: ok([]),
      groupEnsure: ok({ id: "g1", name: "新分组", sortOrder: 0, createdAt: 0 }),
      groupRename: ok(undefined),
      groupDelete: ok(true),
      momentSetVisibility: ok(true),
      momentCommentList: ok([]),
      momentCommentAdd: ok({ id: "c1", content: "x" }),
      momentCommentDelete: ok(true),
      momentLikeToggle: ok(false),
      momentSocial: ok({ commentCount: 0, likeCount: 0, likedByMe: false, visibility: "all" }),
      tokenBudget: ok({ monthlyBudget: 0, monthUsed: 0, monthRemaining: -1, warn80: false }),
      tokenBudgetSet: ok(undefined),
      localUsage: ok({ dbBytes: 0, totalBytes: 0 }),
      sendAttachment: ok({ id: "m1" }),
      friendPackEstimate: ok({ sizeBytes: 0, counts: {} }),
      friendPackExport: ok({ b64: "", fileName: "f.xuyu", savedPath: "/tmp/f.xuyu", sizeBytes: 0, encrypted: false }),
      friendPackPreview: ok({ format: "xuyu-friend-pack", friendName: "小雨", counts: {}, imageFiles: 0, createdAt: 0, appVersion: "1.0.0", encrypted: false }),
      friendPackImport: ok({ imported: {}, mode: "merge", snapshotPath: "/tmp/snap", migratedFrom: null }),
      friendPackPreviewUpload: ok({ format: "xuyu-friend-pack", friendName: "小雨", counts: {}, imageFiles: 0, createdAt: 0, appVersion: "1.0.0", encrypted: false }),
      friendPackImportUpload: ok({ imported: {}, mode: "merge", snapshotPath: "/tmp/snap", migratedFrom: null }),
    },
    // 集成轮：AppearancePage/PluginSlot 依赖 pluginApi（此前缺 mock 致占位页用例崩）
    pluginApi: {
      list: ok([]),
      setEnabled: ok(undefined),
      promptEntries: ok([]),
      emojiImages: ok([]),
      sendEmoji: ok(undefined),
      themeVariables: ok({}),
      registryFetch: ok([]),
      download: ok(""),
      inspectB64: ok(null),
      installB64: ok(undefined),
      uninstall: ok(undefined),
    },
    chatApi: {
      init: ok({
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
      }),
      messages: ok([]),
      send: ok(undefined),
      stop: ok(undefined),
      retry: ok(undefined),
      compress: ok({ merged: 0, pruned: 0, promoted: 0, summariesBefore: 0, summariesAfter: 0 }),
      deleteMessage: ok(true),
    },
  };
});

function boot(locationPath = "/"): void {
  resetRouterForTests();
  window.history.replaceState(null, "", locationPath);
  initRouter();
  render(<App />);
}

beforeEach(() => {
  resetRouterForTests();
});

describe("移动壳骨架（M0）", () => {
  it("启动展示消息页：唯一标题 + 四个 Tab + 底栏", () => {
    boot();
    expect(screen.getByRole("heading", { level: 1, name: "消息" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const tabbar = screen.getByTestId("tabbar");
    expect(tabbar).toBeInTheDocument();
    for (const key of ["messages", "contacts", "moments", "me"]) {
      expect(screen.getByTestId(`tab-${key}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId("tab-messages")).toHaveAttribute("aria-current", "page");
  });

  it("四 Tab 懒挂载：未访问不渲染，首次进入后保持挂载并保留滚动位置", () => {
    boot();
    const panels = ["messages", "contacts", "moments", "me"].map((key) =>
      document.querySelector(`.tab-panel[data-tab="${key}"]`) as HTMLElement,
    );
    for (const p of panels) expect(p).not.toBeNull();
    // M5 修复轮 P1-18：启动只挂载当前 Tab（旧四 Tab 全挂载，首屏做四个页面初始化）
    expect(panels[0].querySelector("h1")).not.toBeNull();
    expect(panels[1].querySelector("h1")).toBeNull();

    const scroll = screen.getByTestId("scroll-messages");
    scroll.scrollTop = 420;
    expect(scroll.scrollTop).toBe(420);

    fireEvent.click(screen.getByTestId("tab-contacts"));
    expect(screen.getByRole("heading", { level: 1, name: "通讯录" })).toBeInTheDocument();
    expect(panels[0].dataset.active).toBe("false");
    expect(panels[1].dataset.active).toBe("true");
    // 首次进入后保持挂载
    expect(panels[1].querySelector("h1")).not.toBeNull();

    fireEvent.click(screen.getByTestId("tab-messages"));
    // 同一 DOM 节点（未卸载重建），scrollTop 保持
    expect(document.querySelector('.tab-panel[data-tab="messages"]')).toBe(panels[0]);
    expect(screen.getByTestId("scroll-messages")).toBe(scroll);
    expect(scroll.scrollTop).toBe(420);
    // 已访问的两个面板保留内容，未访问的 moments/me 不渲染（每页只有一个可见标题）
    expect(document.querySelectorAll("h1")).toHaveLength(2);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(panels.filter((p) => p.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  });

  it("M3/M4 占位二级页可进入：无底栏、标题唯一、页内返回回到原 Tab", async () => {
    boot();
    fireEvent.click(screen.getByTestId("tab-me"));
    for (const route of SECONDARY_ROUTES) {
      if (route.parentTab !== "me") continue;
      // 1.0.16 简洁：宫格只留高频（P11 插件/P12 模型/P14 设置）；
      // P10 外观/P13 备份/P15 关于与设置通用组去重，只保留设置内一处，不再从宫格走查。
      if (!["P11", "P12", "P14"].includes(route.pageId)) continue;
      const entry = screen.getByTestId(`entry-${route.pageId.toLowerCase()}`);
      fireEvent.click(entry);
      expect(screen.getByTestId(`secondary-${route.pageId}`)).toBeInTheDocument();
      expect(screen.queryByTestId("tabbar")).not.toBeInTheDocument();
      expect(screen.getByTestId(`secondary-header-${route.pageId}`).querySelectorAll("h1")).toHaveLength(1);
      // 离场页 280ms 内仍挂载（inert），返回钮须在当前页头内取，避免与离场页同 testid
      fireEvent.click(screen.getByTestId(`secondary-header-${route.pageId}`).querySelector('[data-testid="back-button"]')!);
      await waitFor(() => expect(screen.getByTestId("tabbar")).toBeInTheDocument());
      await waitFor(() => expect(screen.queryByTestId("page-push-exiting")).not.toBeInTheDocument());
      expect(screen.getByRole("heading", { level: 1, name: "我的" })).toBeInTheDocument();
      // 重置场景（避免实际 history.back 异步影响下一个断言）
      fireEvent.click(screen.getByTestId("tab-me"));
    }
  });

  it("一级页入口进入 P05 聊天页并保留输入栏", async () => {
    vi.mocked(api.friendList).mockResolvedValue([
      {
        id: "f1",
        name: "小雨",
        avatar: null,
        remark: null,
        signature: null,
        tags: null,
        groupName: null,
        wakeStart: "07:00",
        wakeEnd: "23:00",
        modelBound: true,
      },
    ]);
    vi.mocked(api.friendGet).mockResolvedValue({
      full: {
        id: "f1",
        name: "小雨",
        remark: null,
        avatarPath: null,
        coverPath: null,
        signature: null,
        gender: null,
        age: null,
        birthday: null,
        region: null,
        tags: [],
        groupName: null,
        persona: { mode: "structured", fields: { personality: "", background: "", speaking: "", relation: "", bottomLine: "" }, greeting: null, examples: "", systemPromptOverride: null, sampling: null },
        schedule: { start: "07:00", end: "23:00" },
        modelBinding: null,
        createdAt: 0,
        updatedAt: 0,
      },
      lorebook: [],
      modelBinding: null,
    } as never);
    boot();
    fireEvent.click(screen.getByTestId("tab-contacts"));
    fireEvent.click(await screen.findByTestId("contacts-friend-f1"));
    // 通讯录点朋友进 P06 详情，再点「发消息」进 P05（S2 决定表 D5）
    expect(await screen.findByTestId("secondary-P06")).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId("p06-message"));
    expect(await screen.findByTestId("page-chat")).toBeInTheDocument();
    expect(await screen.findByTestId("chat-input")).toBeInTheDocument();
    expect(screen.queryByTestId("tabbar")).not.toBeInTheDocument();
  });

  it("1.0.16 简洁：＋直达新建页无抽屉；搜索只剩消息页全局一份；通讯录无 chip/字母索引", async () => {
    boot();
    // 全局搜索一份：消息页搜索框带 .search-expand，空词只给提示不列全部朋友
    const input = screen.getByTestId("messages-search-input");
    expect(input.closest(".search-expand")).not.toBeNull();
    fireEvent.focusIn(input);
    expect(await screen.findByTestId("search-hint")).toBeInTheDocument();
    expect(screen.queryByText("全部朋友")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("取消"));
    // 通讯录：无本地搜索、无分组 chip、无字母索引、无管理分组常驻入口
    fireEvent.click(screen.getByTestId("tab-contacts"));
    expect(screen.queryByTestId("contacts-search-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("contacts-filter")).not.toBeInTheDocument();
    expect(screen.queryByTestId("contacts-alpha-index")).not.toBeInTheDocument();
    expect(screen.queryByTestId("contacts-manage-groups")).not.toBeInTheDocument();
    // ＋直达新建页（P08），不弹新建抽屉
    fireEvent.click(screen.getByTestId("contacts-plus"));
    expect(await screen.findByTestId("secondary-P08")).toBeInTheDocument();
    expect(screen.queryByTestId("contacts-plus-sheet")).not.toBeInTheDocument();
    expect(screen.queryByTestId("messages-plus-sheet")).not.toBeInTheDocument();
  });

  it("聚焦输入框时键盘状态打开（底栏据此隐藏），失焦后恢复", async () => {
    boot();
    const input = screen.getByTestId("messages-search-input");
    fireEvent.focusIn(input);
    expect(document.documentElement.dataset.keyboard).toBe("open");
    fireEvent.focusOut(input);
    await waitFor(() => expect(document.documentElement.dataset.keyboard).toBe("closed"));
  });

  it("样式规则：键盘打开时底栏 display:none，触控目标 ≥44dp，尺寸全部走变量", () => {
    const root = __dirname;
    // M8：外壳/底栏/图标按钮样式归位 base.css（tokens→base→shell→forms→chat→social 加载序）
    const shell = readFileSync(resolve(root, "styles/base.css"), "utf8");
    const tokens = readFileSync(resolve(root, "styles/tokens.css"), "utf8");
    expect(shell).toMatch(/:root\[data-keyboard="open"\]\s*\.tabbar\s*\{\s*display:\s*none;/);
    expect(tokens).toMatch(/--touch-min:\s*44px;/);
    expect(shell).toMatch(/\.tab-item\s*\{[^}]*flex:\s*1;/);
    expect(shell).toMatch(/\.icon-button\s*\{[^}]*width:\s*var\(--touch-min\);[^}]*height:\s*var\(--touch-min\);/);
    expect(tokens).toMatch(/--safe-top:\s*env\(safe-area-inset-top/);
    expect(tokens).toMatch(/--safe-bottom:\s*env\(safe-area-inset-bottom/);
    // 不写死颜色：tokens.css 之外的颜色应全部来自 var()
    expect(shell).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("四 Tab 文案与页面标题符合 S2 页面地图", () => {
    boot();
    const labels = ["tab-messages", "tab-contacts", "tab-moments", "tab-me"].map(
      (id) => screen.getByTestId(id).querySelector(".tab-item__label")?.textContent,
    );
    expect(labels).toEqual(["消息", "通讯录", "动态", "我的"]);
    // M5 修复轮 P1-18：懒挂载——先切到「我的」再断言其内容
    fireEvent.click(screen.getByTestId("tab-me"));
    const meScroll = screen.getByTestId("scroll-me");
    // 宫格高频四项在；外观/备份/关于已移出宫格（设置内唯一处），数据概览已删
    expect(meScroll.textContent).toContain("我的动态");
    expect(meScroll.textContent).toContain("插件中心");
    expect(meScroll.textContent).toContain("模型服务");
    expect(meScroll.textContent).toContain("设置");
    expect(screen.queryByTestId("entry-p10")).not.toBeInTheDocument();
    expect(screen.queryByTestId("entry-p13")).not.toBeInTheDocument();
    expect(screen.queryByTestId("entry-p15")).not.toBeInTheDocument();
    expect(screen.queryByTestId("me-stats")).not.toBeInTheDocument();
    expect(meScroll.textContent).not.toContain("数据概览");
  });
});

