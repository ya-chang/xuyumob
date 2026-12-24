// M3 P10/P11/P14/P15 关键回归（M3 出口）：
// ① P10 外观参数即时生效 + 持久化 + 恢复默认一键还原；
// ② P11 市场失败显示缓存与重试、不白屏；
// ③ P14 清空全部数据二次确认（勾选前不可确认）；
// ④ P15 手动检查更新：打开页面不自动请求（S1B/S5B）。
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AboutPage } from "./AboutPage";
import { AppearancePage } from "./AppearancePage";
import { PluginCenterPage } from "./PluginCenterPage";
import { SettingsPage } from "./SettingsPage";
import { DEFAULT_THEME, loadTheme, saveTheme } from "../lib/theme";
import { initRouter, resetRouterForTests } from "../lib/router";

vi.mock("../lib/api", () => {
  const ok = (value: unknown) => vi.fn(() => Promise.resolve(value));
  return ({
  logTail: ok(""),
  SETTING_KEYS: {
    showThinking: "chat.show_thinking",
    showTokenUsage: "chat.show_token_usage",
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
    maxOutputTokens: "t.max",
    dailyWarnTokens: "t.warn",
    compressPct: "t.pct",
    summaryMode: "t.sum",
    memoryTokenBudget: "memory.token_budget",
    summaryTokenBudget: "memory.summary_token_budget",
    recentRounds: "chat.recent_rounds",
  },
  MEMORY_TOKEN_BUDGET_MIN: 200,
  MEMORY_TOKEN_BUDGET_MAX: 2000,
  MEMORY_SUMMARY_TOKEN_BUDGET_MIN: 0,
  MEMORY_SUMMARY_TOKEN_BUDGET_MAX: 1000,
  RECENT_ROUNDS_MIN: 5,
  RECENT_ROUNDS_MAX: 100,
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
  api: {
    settingGet: vi.fn(async (k: string) => (k === "app.language" ? "zh-CN" : null)),
    settingSet: ok(undefined),
    dataWipeAll: ok(undefined),
    friendList: ok([]),
  },
  // M4 审计①/②/④：应用锁/通知/背景/版本注入的新 API
  appApi: {
    lockSetConfig: ok({ ok: true }),
    lockAuth: ok({ ok: true }),
    notifyPost: ok({ sent: false }),
    notifyRequest: ok({ granted: false }),
    notifyGranted: ok({ granted: true }),
  },
  appInfo: ok({
    version: "1.0.0",
    versionCode: 1000004,
    dataFormatVersion: "3",
    schemaVersion: 3,
    platform: "android",
    keystoreBackend: "mock",
  }),
  systemSetAppearance: ok(undefined),
  themeBgSave: ok("bgfile:/tmp/bg.img"),
  themeBgRemove: ok(undefined),
  playNotifySound: ok(true),
  inQuietHours: () => false,
  // M5：检查更新走 Rust 清单链路（M4-C），mock updateApi 而非 fetch
  updateApi: {
    check: ok({
      manifest: {
        version: "0.9.0",
        versionCode: 1,
        apkUrl: "https://xuyu.lxi.be/u.apk",
        sha256: "ab00000000000000000000000000000000000000000000000000000000000000",
        minSystem: "Android 8.0",
        releaseNotes: "",
      },
      isNewer: false,
      manifestSha256: "",
    }),
    download: ok({ ok: true }),
    install: ok({ ok: true }),
  },
  pluginApi: {
    list: ok([]),
    registryFetch: vi.fn(() => Promise.reject(new Error("网络不可达"))),
    installB64: ok(undefined),
    inspectB64: ok({ id: "demo-theme", name: "演示主题", version: "1.0.0", kind: "theme", author: "官方", description: "", permissions: [], scope: "", trust: "unverified", restricted: true, autoUpdateAllowed: false, blockedSlots: [] }),
    uninstall: ok(undefined),
    setEnabled: ok(undefined),
    emojiImages: ok([]),
    promptEntries: ok([]),
    themeVariables: ok({}),
    download: ok(""),
    sendEmoji: ok(""),
  },
  });
});

import { api, pluginApi } from "../lib/api";

beforeEach(() => {
  localStorage.clear(); localStorage.setItem("xuyu.app.language", "zh-CN");
  resetRouterForTests();
  initRouter();
  vi.restoreAllMocks();
});

describe("P10 主题外观（M3 验收2）", () => {
  it("强调色在高级区即时写变量并持久化；恢复默认一键还原；无圆角/色块/更多美化", () => {
    render(<AppearancePage parentTab="me" />);
    expect(screen.queryByTestId("p10-tabs")).toBeNull();
    expect(screen.queryByTestId("p10-smooth")).toBeNull();
    expect(screen.queryByTestId("p10-chatbg-swatches")).toBeNull();
    expect(document.querySelectorAll(".accent-swatch").length).toBe(0);
    fireEvent.click(screen.getByTestId("p10-fold-advanced"));
    // 选一个非默认强调色
    const swatches = document.querySelectorAll(".accent-swatch");
    expect(swatches.length).toBeGreaterThan(1);
    fireEvent.click(swatches[1] as HTMLElement);
    const stored = loadTheme();
    expect(stored.accent).not.toBe(DEFAULT_THEME.accent);
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toContain(stored.accent); // 深色档 light-dark 双值，浅色值在内
    // 恢复默认
    fireEvent.click(screen.getByTestId("p10-reset"));
    const after = loadTheme();
    expect(after.accent).toBe(DEFAULT_THEME.accent);
    expect(after.smooth).toBe(DEFAULT_THEME.smooth);
    expect(after.fontScale).toBe(DEFAULT_THEME.fontScale);
  });

  it("深色三档写 data-theme，字号保留", () => {
    render(<AppearancePage parentTab="me" />);
    const darkBtn = screen.getByTestId("p10-dark-dark");
    fireEvent.click(darkBtn);
    expect(document.documentElement.dataset.theme).toBe("dark");
    const stored = loadTheme();
    expect(stored.dark).toBe("dark");
    // 持久化重启不丢：重新读取
    saveTheme(stored);
    expect(loadTheme().dark).toBe("dark");
  });
});

describe("P11 插件中心（M3 验收3）", () => {
  it("市场失败显示缓存列表与重试，不白屏", async () => {
    localStorage.setItem(
      "xuyu.plugins.registryCache",
      JSON.stringify({
        at: Date.now(),
        sourceUrl: "https://xuyu.lxi.be/plugins/registry.json",
        items: [
          {
            id: "demo-theme",
            name: "演示主题",
            version: "1.0.0",
            kind: "theme",
            author: "官方",
            description: "示例主题包",
            permissions: [],
            size: 1024,
            downloadUrl: "https://xuyu.lxi.be/plugins/demo.xuyu-plugin",
            sha256: "ab".repeat(32),
          },
        ],
      }),
    );
    render(<PluginCenterPage parentTab="me" />);
    // 1.0.16：市场不自动联网，先显缓存，手动刷新失败才报错
    await waitFor(() => expect(screen.getByTestId("p11-item-demo-theme")).toBeTruthy());
    expect(pluginApi.registryFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("刷新市场（手动，零 Token）"));
    await waitFor(() => {
      expect(screen.getByTestId("p11-market-error")).toBeTruthy();
      expect(screen.getByTestId("p11-item-demo-theme")).toBeTruthy();
      expect(screen.getByTestId("p11-market-retry")).toBeTruthy();
    });
    expect(pluginApi.registryFetch).toHaveBeenCalled();
    expect(screen.getByTestId("p11-safety-note").textContent).toContain("禁止脚本与联网");
    fireEvent.click(screen.getByText("已安装"));
    expect(screen.getByTestId("p11-installed-empty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("p11-seg-market"));
    // 定版分类 chips + 扩展位标注开关
    expect(screen.getByTestId("p11-cat-chat")).toBeTruthy();
    expect(screen.getByTestId("p11-cat-appearance")).toBeTruthy();
    expect(screen.getByTestId("p11-cat-voice")).toBeTruthy();
    expect(screen.getByTestId("p11-cat-advanced")).toBeTruthy();
    expect(screen.getByTestId("p11-slot-marks")).toBeTruthy();
    fireEvent.click(screen.getByTestId("p11-cat-appearance"));
    expect(screen.getByTestId("p11-item-demo-theme")).toBeTruthy();
    fireEvent.click(screen.getByTestId("p11-cat-all"));
    // 详情先看权限再装：点行进详情，安装按钮在详情内
    fireEvent.click(screen.getByTestId("p11-item-demo-theme"));
    expect(screen.getByTestId("p11-detail-perms")).toBeTruthy();
    expect(screen.getByTestId("p11-detail-install")).toBeTruthy();
  });
});

describe("P14 设置（M3 验收4）", () => {
  it("清空全部数据需二次确认勾选后才可执行", async () => {
    render(<SettingsPage parentTab="me" />);
    fireEvent.click(screen.getByTestId("p14-fold-danger").querySelector("button")!);
    expect(screen.queryByTestId("p14-clear-cache")).toBeNull();
    fireEvent.click(screen.getByTestId("p14-wipe"));
    const confirm = screen.getByTestId("p14-wipe-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /不可恢复/ }));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm); // 普通点击不触发（长按门控）
    expect(api.dataWipeAll).not.toHaveBeenCalled();
    fireEvent.pointerDown(confirm);
    await waitFor(() => expect(api.dataWipeAll).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("固定开关与 P05 同源写 settings 表", () => {
    render(<SettingsPage parentTab="me" />);
    fireEvent.click(screen.getByTestId("p14-fold-chat").querySelector("button")!);
    expect(screen.getByTestId("p14-summary-mode")).toBeTruthy();
    expect(screen.queryByTestId("p14-fold-language")).toBeNull();
    expect(screen.queryByTestId("p14-language")).toBeNull();
    // M9：气泡 Token 显示已接真（聊天页 init.showTokenUsage 消费）
    const usage = screen.getByTestId("p14-show-usage").querySelector("input") as HTMLInputElement;
    expect(usage.disabled).toBe(false);
    fireEvent.click(usage);
    expect(api.settingSet).toHaveBeenCalledWith("chat.show_token_usage", expect.any(String));
    const toggle = screen.getByTestId("p14-show-thinking").querySelector("input") as HTMLInputElement;
    fireEvent.click(toggle);
    expect(api.settingSet).toHaveBeenCalledWith("chat.show_thinking", expect.any(String));
    // 记忆三层注入预算滑杆（摘要方式附近）：默认 600、200–2000，改动写 memory.token_budget
    const budget = screen.getByTestId("p14-memory-token-budget") as HTMLInputElement;
    expect(budget.min).toBe("200");
    expect(budget.max).toBe("2000");
    expect(budget.value).toBe("600");
    fireEvent.change(budget, { target: { value: "1200" } });
    expect(api.settingSet).toHaveBeenCalledWith("memory.token_budget", "1200");
    // 1.0.21 子任务D：摘要上限滑杆默认 200、0–1000，改动写 memory.summary_token_budget
    const summaryBudget = screen.getByTestId("p14-summary-token-budget") as HTMLInputElement;
    expect(summaryBudget.min).toBe("0");
    expect(summaryBudget.max).toBe("1000");
    expect(summaryBudget.value).toBe("200");
    fireEvent.change(summaryBudget, { target: { value: "500" } });
    expect(api.settingSet).toHaveBeenCalledWith("memory.summary_token_budget", "500");
    // 最近对话轮数滑杆默认 15、5–100，改动写 chat.recent_rounds
    const recentRounds = screen.getByTestId("p14-recent-rounds") as HTMLInputElement;
    expect(recentRounds.min).toBe("5");
    expect(recentRounds.max).toBe("100");
    expect(recentRounds.value).toBe("15");
    fireEvent.change(recentRounds, { target: { value: "30" } });
    expect(api.settingSet).toHaveBeenCalledWith("chat.recent_rounds", "30");
  });
});

describe("P15 关于（M3 验收5）", () => {
  it("打开页面不自动请求更新（S1B）；仅手动按钮触发", async () => {
    const { updateApi } = await import("../lib/api");
    render(<AboutPage parentTab="me" />);
    await new Promise((r) => setTimeout(r, 30));
    expect(updateApi.check).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("p15-check-update"));
    await waitFor(() => expect(updateApi.check).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("p15-latest")).toBeTruthy());
  });

  it("诊断信息明示不含聊天/人设/Key（M4：复制前先弹预览）", async () => {
    render(<AboutPage parentTab="me" />);
    expect(screen.getByTestId("p15-copy-diag").textContent).toContain("不含聊天/人设/Key");
    // M4 审计②：先弹预览明示内容，再确认复制（S5B 开源区已删）
    fireEvent.click(screen.getByTestId("p15-copy-diag"));
    await waitFor(() => expect(screen.getByTestId("p15-diag-preview")).toBeTruthy());
    expect(screen.getByTestId("p15-diag-preview").textContent).toContain("不含聊天记录、人设内容与 API Key");
    expect(screen.getByTestId("p15-diag-confirm")).toBeTruthy();
  });
});
