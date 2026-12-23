//! D 组边界条件审计回归（前端）：空数据 / 超大 / 损坏水合 / 断网超时。
//! 只新增独立测试文件，不改 B 组正在动的 src/ 源码；发现的问题见报告。
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { api, inQuietHours, roughTokens } from "./api";
import { fmtTime, renderRich } from "./chat-format";
import { FILE_LIMITS, fileTooLarge } from "./file-limit";
import { compressDataUrl, compressImage } from "./image";
import { clampNumStr, formatTokens } from "./num";
import { isAwake, normalizeRestReply } from "./presence";
import { DEFAULT_THEME, loadTheme } from "./theme";

const mockInvoke = vi.mocked(invoke);
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("①③ 作息坏值水合（presence）", () => {
  const noon = new Date(2026, 11, 22, 12, 0);
  it("空/坏作息回落默认清醒段，不崩", () => {
    expect(isAwake({ wakeStart: "", wakeEnd: "" }, noon)).toBe(true);
    expect(isAwake({ wakeStart: "abc", wakeEnd: "xyz" }, noon)).toBe(true);
    expect(isAwake({ wakeStart: "25:99", wakeEnd: "26:99" }, noon)).toBe(false);
  });
  it("跨夜清醒段", () => {
    expect(isAwake({ wakeStart: "22:00", wakeEnd: "06:00" }, new Date(2026, 11, 22, 23, 30))).toBe(true);
    expect(isAwake({ wakeStart: "22:00", wakeEnd: "06:00" }, noon)).toBe(false);
  });
  it("restReply 非法值归一 normal", () => {
    expect(normalizeRestReply("hacked")).toBe("normal");
    expect(normalizeRestReply(null)).toBe("normal");
    expect(normalizeRestReply("offline")).toBe("offline");
  });
});

describe("② 数字极端值（num）", () => {
  it("NaN/Infinity/超大不进 UI", () => {
    expect(formatTokens(Number.NaN)).toBe("—");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatTokens(1e21)).not.toContain("NaN");
    expect(clampNumStr("1e999", 0, 100)).toBe("");
    expect(clampNumStr("NaN", 0, 100)).toBe("");
    expect(clampNumStr("  42  ", 0, 100)).toBe("42");
  });
  it("roughTokens 空/超长不崩", () => {
    expect(roughTokens("")).toBe(0);
    expect(roughTokens("絮".repeat(100_000))).toBe(100_000);
  });
});

describe("③ 主题坏值水合（theme）", () => {
  it("坏 JSON / 数组 / 类型错位回落默认或钳制", () => {
    localStorage.setItem("xuyu.theme", "{坏JSON");
    expect(loadTheme()).toEqual(DEFAULT_THEME);
    localStorage.setItem("xuyu.theme", "[1,2,3]");
    expect(loadTheme().accent).toBe(DEFAULT_THEME.accent);
    localStorage.setItem(
      "xuyu.theme",
      JSON.stringify({ dark: "neon", accent: 123, smooth: "fast", fontScale: 9999, chatBg: 42, cssVars: [] }),
    );
    const cfg = loadTheme();
    expect(cfg.dark).toBe("system");
    expect(cfg.accent).toBe(DEFAULT_THEME.accent);
    expect(cfg.smooth).toBe(DEFAULT_THEME.smooth);
    expect(cfg.fontScale).toBe(130);
    expect(cfg.chatBg).toBeNull();
    expect(cfg.cssVars).toBeUndefined();
  });
});

describe("②③ 图片压缩边界（image）", () => {
  it("空 data URL 返回空，不抛", async () => {
    await expect(compressDataUrl("")).resolves.toEqual({ full: "", thumb: "" });
  });
  it("空文件不抛（jsdom 退化路径）", async () => {
    const out = await compressImage(new File([], "empty.png", { type: "image/png" }));
    expect(typeof out.full).toBe("string");
  });
});

describe("②③ 富文本渲染边界（chat-format）", () => {
  it("空/未闭合标记不崩", () => {
    expect(renderRich("")).toHaveLength(1);
    expect(renderRich("**未闭合粗体")).toHaveLength(1);
    expect(renderRich("```未闭合代码块").length).toBeGreaterThanOrEqual(1);
    expect(renderRich("`未闭合行内码")).toHaveLength(1);
  });
  it("javascript: 链接不渲染为可点链接", () => {
    const nodes = renderRich("[点我](javascript:alert(1))");
    expect(JSON.stringify(nodes)).not.toContain("msg-link");
  });
  it("超长消息（10 万字）渲染完成不挂", () => {
    const nodes = renderRich("絮语".repeat(50_000));
    expect(nodes.length).toBeGreaterThan(0);
  });
});

describe("③ 朋友坏行水合（api.friendGet）", () => {
  it("persona/tags/schedule/binding 全坏时回落默认形状", async () => {
    mockInvoke.mockResolvedValueOnce({
      full: {
        id: "f1", name: "坏行君", remark: null, avatarPath: null, coverPath: null,
        signature: null, gender: null, age: null, birthday: null, region: null,
        tags: "{\"不是数组\":1}", groupName: null,
        persona: "{坏JSON", schedule: "null",
        modelBinding: "{\"providerId\":\"p1\",\"model\":null,\"contextWindow\":-5}",
        createdAt: 1, updatedAt: 1,
      },
      lorebook: null,
      modelBinding: null,
    });
    const view = await api.friendGet("f1");
    expect(view?.full.tags).toEqual([]);
    expect(view?.full.persona.fields.personality).toBe("");
    expect(view?.full.schedule.start).toBe("08:00");
    expect(view?.full.modelBinding?.contextWindow).toBeNull();
    expect(view?.lorebook).toEqual([]);
  });
  it("朋友不存在返回 null", async () => {
    mockInvoke.mockResolvedValueOnce(null);
    await expect(api.friendGet("nope")).resolves.toBeNull();
  });
});

describe("⑤ 断网/超时（api 网络类 invoke）", () => {
  it("providerFetchModels 去重过滤空项并保留窗口标注（1.0.18 不丢 ModelInfo）", async () => {
    mockInvoke.mockResolvedValueOnce(["m1", { id: "m2", contextWindow: 131072 }, "m1", { id: "m1", contextWindow: 64000 }, null, { id: "" }, ""]);
    const models = await api.providerFetchModels({
      providerId: "p1", baseUrl: "https://api.example.com", apiKey: null, allowPrivateHttp: false,
    });
    expect(models).toEqual([
      { id: "m1", contextWindow: 64000 },
      { id: "m2", contextWindow: 131072 },
    ]);
  });
  it("后端永不返回时 20s 前端超时给出中文错误（不无限转圈）", async () => {
    vi.useFakeTimers();
    mockInvoke.mockReturnValueOnce(new Promise(() => undefined));
    const p = api.providerTest("p1");
    const assertion = expect(p).rejects.toThrow(/测试连接超时/);
    await vi.advanceTimersByTimeAsync(20_001);
    await assertion;
  });
  it("免打扰时段跨午夜与坏值不崩", () => {
    expect(inQuietHours(new Date(2026, 11, 22, 23, 0), "22:00", "07:00")).toBe(true);
    expect(inQuietHours(new Date(2026, 11, 22, 12, 0), "22:00", "07:00")).toBe(false);
    expect(typeof inQuietHours(new Date(), "坏", "值")).toBe("boolean");
  });
});

describe("跨界收口 D 组小修", () => {
  it("fmtTime(NaN/Infinity) 兜底为空，不渲染 NaN:NaN", () => {
    expect(fmtTime(Number.NaN)).toBe("");
    expect(fmtTime(Number.POSITIVE_INFINITY)).toBe("");
    expect(fmtTime(1e30)).toBe("");
    expect(fmtTime(Date.now())).toMatch(/^\d{2}:\d{2}$/);
  });
  it("inQuietHours 超界时分钳制、坏值按无免打扰", () => {
    // 25:99 钳到 23:59，23:30 在 22:00–23:59 内
    expect(inQuietHours(new Date(2026, 11, 22, 23, 30), "22:00", "25:99")).toBe(true);
    expect(inQuietHours(new Date(2026, 11, 22, 12, 0), "坏", "07:00")).toBe(false);
    expect(inQuietHours(new Date(Number.NaN), "22:00", "07:00")).toBe(false);
  });
  it("fileTooLarge 超限中文提示、未超限放行", () => {
    expect(fileTooLarge({ size: FILE_LIMITS.plugin + 1 }, FILE_LIMITS.plugin, "插件包")).toContain("插件包过大");
    expect(fileTooLarge({ size: FILE_LIMITS.plugin }, FILE_LIMITS.plugin, "插件包")).toBeNull();
  });
  it("hydrateFriend 字段类型错位逐字段归一", async () => {
    mockInvoke.mockResolvedValueOnce({
      full: {
        id: 42, name: null, remark: 7, avatarPath: {}, coverPath: null,
        signature: null, gender: null, age: "18", birthday: null, region: null,
        tags: JSON.stringify(["ok", 1, null]), groupName: null,
        persona: JSON.stringify({
          mode: 1, fields: { personality: 9, background: "背景" },
          text: null, sampling: { temperature: "hot", topP: 0.9 },
          promptPacks: ["p1", 2],
        }),
        schedule: JSON.stringify({ start: 8, end: "23:00", enabled: "yes", patSuffix: 3 }),
        modelBinding: "null",
        createdAt: "昨天", updatedAt: null,
      },
      lorebook: null,
      modelBinding: null,
    });
    const view = await api.friendGet("f1");
    expect(view?.full.id).toBe("");
    expect(view?.full.name).toBe("");
    expect(view?.full.remark).toBeNull();
    expect(view?.full.age).toBeNull();
    expect(view?.full.tags).toEqual(["ok"]);
    expect(view?.full.persona.fields.personality).toBe("");
    expect(view?.full.persona.fields.background).toBe("背景");
    expect(view?.full.persona.sampling?.temperature).toBeNull();
    expect(view?.full.persona.sampling?.topP).toBe(0.9);
    expect(view?.full.persona.promptPacks).toEqual(["p1"]);
    expect(view?.full.schedule.start).toBe("08:00");
    expect(view?.full.schedule.enabled).toBe(true);
    expect(view?.full.modelBinding).toBeNull();
    expect(view?.full.createdAt).toBe(0);
  });
});
