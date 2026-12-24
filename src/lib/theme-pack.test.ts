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
