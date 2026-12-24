// 1.0.24 两插件链路审计：主题对账自愈 + 手调变量保留 + 市场条目规范化。
import { beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.fn();
const varsMock = vi.fn();
vi.mock("./api", () => ({
  api: { settingSet: vi.fn().mockResolvedValue(undefined) },
  pluginApi: {
    list: (...a: unknown[]) => listMock(...a),
    themeVariables: (...a: unknown[]) => varsMock(...a),
  },
  systemSetAppearance: vi.fn().mockResolvedValue(undefined),
  themeBgLoad: vi.fn(),
  themeBgRemove: vi.fn(),
  themeBgSave: vi.fn(),
}));

import { loadTheme, mergePackVars, reconcileThemePacks, saveTheme, DEFAULT_THEME } from "./theme";

describe("mergePackVars", () => {
  it("停用主题包只移除包变量，用户手调气泡色保留", () => {
    const prev = { "--accent": "#476b9c", "--bubble-self": "#476b9c" };
    const current = { ...prev, "--bubble-self": "#5f7d6a", "--bubble-me": "#5f7d6a" };
    expect(mergePackVars(current, prev, {})).toEqual({
      "--bubble-self": "#5f7d6a",
      "--bubble-me": "#5f7d6a",
    });
  });
  it("包更新后新变量生效，未手调键不残留旧值", () => {
    expect(
      mergePackVars({ "--accent": "#111" }, { "--accent": "#111" }, { "--accent": "#222" }),
    ).toEqual({ "--accent": "#222" });
  });
});

describe("reconcileThemePacks", () => {
  beforeEach(() => {
    localStorage.clear();
    listMock.mockReset();
    varsMock.mockReset();
  });

  it("清幽灵/停用包、刷新已启用包、保留手调变量", async () => {
    localStorage.setItem("xuyu.theme.packOrder", JSON.stringify(["liquid-glass", "gold-bubbles", "ghost"]));
    localStorage.setItem("xuyu.theme.packVars.liquid-glass", JSON.stringify({ "--accent": "#476b9c" }));
    localStorage.setItem("xuyu.theme.packVars.gold-bubbles", JSON.stringify({ "--bubble-radius": "18px" }));
    localStorage.setItem("xuyu.theme.packVars.ghost", JSON.stringify({ "--bg": "#000" }));
    localStorage.setItem("xuyu.theme.variant.ghost", "brown");
    saveTheme({
      ...DEFAULT_THEME,
      cssVars: { "--accent": "#476b9c", "--bubble-radius": "18px", "--bg": "#000", "--bubble-me": "#5f7d6a" },
    });
    listMock.mockResolvedValue([
      { id: "liquid-glass", kind: "theme", enabled: false },
      { id: "gold-bubbles", kind: "theme", enabled: true },
    ]);
    varsMock.mockResolvedValue({ "--bubble-radius": "18px", "--bubble-bg-image": "url(data:image/webp;base64,AAAA)" });

    await expect(reconcileThemePacks()).resolves.toBe(true);
    expect(JSON.parse(localStorage.getItem("xuyu.theme.packOrder")!)).toEqual(["gold-bubbles"]);
    expect(localStorage.getItem("xuyu.theme.packVars.ghost")).toBeNull();
    expect(localStorage.getItem("xuyu.theme.variant.ghost")).toBeNull();
    const css = loadTheme().cssVars!;
    expect(css["--accent"]).toBeUndefined();
    expect(css["--bg"]).toBeUndefined();
    expect(css["--bubble-bg-image"]).toContain("data:image/webp");
    expect(css["--bubble-me"]).toBe("#5f7d6a");
  });

  it("变体残留导致读变量失败时清选择重试自愈", async () => {
    localStorage.setItem("xuyu.theme.variant.gold-bubbles", "removed-variant");
    listMock.mockResolvedValue([{ id: "gold-bubbles", kind: "theme", enabled: true }]);
    varsMock
      .mockRejectedValueOnce(new Error("主题变体不存在"))
      .mockResolvedValueOnce({ "--bubble-radius": "18px" });
    await expect(reconcileThemePacks()).resolves.toBe(true);
    expect(localStorage.getItem("xuyu.theme.variant.gold-bubbles")).toBeNull();
    expect(loadTheme().cssVars?.["--bubble-radius"]).toBe("18px");
  });

  it("读不到插件登记时不动现状", async () => {
    saveTheme({ ...DEFAULT_THEME, cssVars: { "--accent": "#476b9c" } });
    listMock.mockRejectedValue(new Error("bridge down"));
    await expect(reconcileThemePacks()).resolves.toBe(false);
    expect(loadTheme().cssVars?.["--accent"]).toBe("#476b9c");
  });
});

// —— 1.0.27 链路修复 ——
import { computePackConflicts, resolveUserVars, themePackNotices } from "./theme";

describe("resolveUserVars（备份恢复幽灵主题）", () => {
  it("旧备份无溯源、无包：61 键包变量全清，只留手调键", () => {
    const ghost: Record<string, string> = { "--bubble-self": "#5f7d6a", "--bubble-bg-image": "url(data:image/webp;base64,AAAA)" };
    for (let i = 0; i < 59; i++) ghost[`--glass-x${i}`] = "1px";
    expect(resolveUserVars(ghost, {})).toEqual({ "--bubble-self": "#5f7d6a" });
  });
  it("与旧包值不同的键是显式覆盖（任意键保留），同值不算手调", () => {
    expect(resolveUserVars(
      { "--accent": "#111111", "--bg": "#fff" },
      { "--accent": "#476b9c", "--bg": "#fff" },
    )).toEqual({ "--accent": "#111111" });
  });
  it("cssUserVars 溯源键恢复后保留，用户已删的不复活", () => {
    expect(resolveUserVars(
      { "--accent": "#111111" }, {}, { "--accent": "#111111", "--bg": "#000" },
    )).toEqual({ "--accent": "#111111" });
  });
});

describe("computePackConflicts（冲突赢家）", () => {
  it("order 靠后者赢，同值不算冲突", () => {
    const vars = {
      "liquid-glass": { "--bubble-radius": "12px", "--bubble-blur": "20px", "--glass": "x" },
      "gold-bubbles": { "--bubble-radius": "18px", "--bubble-blur": "0px", "--glass": "x" },
    };
    expect(computePackConflicts(["liquid-glass", "gold-bubbles"], vars)).toEqual([
      { key: "--bubble-blur", winnerId: "gold-bubbles", loserIds: ["liquid-glass"] },
      { key: "--bubble-radius", winnerId: "gold-bubbles", loserIds: ["liquid-glass"] },
    ]);
    // order 翻转则赢家翻转（恢复靠 packOrder 进备份防此事）
    expect(computePackConflicts(["gold-bubbles", "liquid-glass"], vars)[0].winnerId).toBe("liquid-glass");
  });
});

describe("reconcile 1.0.27", () => {
  beforeEach(() => {
    localStorage.clear();
    listMock.mockReset();
    varsMock.mockReset();
  });

  it("恢复到无插件环境：幽灵变量清、手调保留、溯源与 order 写回配置", async () => {
    saveTheme({
      ...DEFAULT_THEME,
      cssVars: { "--glass": "x", "--bubble-radius": "18px", "--bubble-bg-image": "url(data:image/webp;base64,AAAA)", "--bubble-self": "#5f7d6a" },
    });
    listMock.mockResolvedValue([]);
    await expect(reconcileThemePacks()).resolves.toBe(true);
    const cfg = loadTheme();
    expect(cfg.cssVars).toEqual({ "--bubble-self": "#5f7d6a" });
    expect(cfg.cssUserVars).toEqual({ "--bubble-self": "#5f7d6a" });
    expect(cfg.packOrder).toEqual([]);
  });

  it("packOrder 从备份配置重建，冲突赢家不翻转", async () => {
    // 恢复后 localStorage 无 order，配置（备份）里有 [玻璃, 洒金]
    saveTheme({ ...DEFAULT_THEME, packOrder: ["liquid-glass", "gold-bubbles"], cssVars: {} });
    listMock.mockResolvedValue([
      { id: "gold-bubbles", kind: "theme", enabled: true },
      { id: "liquid-glass", kind: "theme", enabled: true },
    ]);
    varsMock.mockImplementation(async (id: string) =>
      id === "gold-bubbles" ? { "--bubble-radius": "18px" } : { "--bubble-radius": "12px" });
    await reconcileThemePacks();
    expect(JSON.parse(localStorage.getItem("xuyu.theme.packOrder")!)).toEqual(["liquid-glass", "gold-bubbles"]);
    expect(loadTheme().cssVars?.["--bubble-radius"]).toBe("18px");
    expect(loadTheme().packOrder).toEqual(["liquid-glass", "gold-bubbles"]);
  });

  it("落盘篡改（带签名验不过）：变量不应用、快照清、明示提示", async () => {
    localStorage.setItem("xuyu.theme.packOrder", JSON.stringify(["liquid-glass"]));
    localStorage.setItem("xuyu.theme.packVars.liquid-glass", JSON.stringify({ "--glass": "old" }));
    saveTheme({ ...DEFAULT_THEME, cssVars: { "--glass": "old" } });
    listMock.mockResolvedValue([
      { id: "liquid-glass", kind: "theme", enabled: true, name: "液态玻璃", signature: "a".repeat(64), verified: false },
    ]);
    await reconcileThemePacks();
    expect(varsMock).not.toHaveBeenCalled();
    expect(loadTheme().cssVars?.["--glass"]).toBeUndefined();
    expect(localStorage.getItem("xuyu.theme.packVars.liquid-glass")).toBeNull();
    expect(themePackNotices().join("")).toContain("签名校验失败");
  });

  it("未签名包主题照常应用（手动装的受限包不误伤）", async () => {
    listMock.mockResolvedValue([
      { id: "gold-bubbles", kind: "theme", enabled: true, name: "洒金气泡", signature: "", verified: false },
    ]);
    varsMock.mockResolvedValue({ "--bubble-radius": "18px" });
    await reconcileThemePacks();
    expect(loadTheme().cssVars?.["--bubble-radius"]).toBe("18px");
    expect(themePackNotices()).toEqual([]);
  });

  it("取变量失败用旧快照但明示提示，不静默掩盖", async () => {
    localStorage.setItem("xuyu.theme.packVars.liquid-glass", JSON.stringify({ "--glass": "snap" }));
    listMock.mockResolvedValue([
      { id: "liquid-glass", kind: "theme", enabled: true, name: "液态玻璃", signature: "a".repeat(64), verified: true },
    ]);
    varsMock.mockRejectedValue(new Error("插件目录不存在或不合法"));
    await reconcileThemePacks();
    expect(loadTheme().cssVars?.["--glass"]).toBe("snap");
    expect(themePackNotices().join("")).toContain("暂用上次的样式快照");
  });
});
