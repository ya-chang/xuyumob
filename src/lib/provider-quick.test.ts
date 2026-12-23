import { describe, expect, it } from "vitest";
import { PROVIDER_PRESETS } from "../data/providerPresets";
import {
  KEY_GUIDE_STEPS,
  deriveProviderName,
  friendlyProbeError,
  normalizeQuickBaseUrl,
  parseQuickPaste,
  selfCheckItems,
} from "./provider-quick";

describe("不预置中转地址 / 拿 Key 向导", () => {
  it("模板无硬编码 Key；自定义服务地址为空自填", () => {
    expect(JSON.stringify(PROVIDER_PRESETS)).not.toMatch(/sk-[A-Za-z0-9._-]{8,}/);
    expect(PROVIDER_PRESETS.find((x) => x.id === "custom")?.baseUrl).toBe("");
  });

  it("四步向导讲清去哪拿 Key，不推荐具体商家", () => {
    expect(KEY_GUIDE_STEPS).toHaveLength(4);
    const text = KEY_GUIDE_STEPS.map((x) => x.title + x.line).join("");
    expect(text).toContain("控制台");
    expect(text).toContain("只完整显示这一次");
    expect(text).toContain("保存并测试连接");
  });
});

describe("normalizeQuickBaseUrl 粘贴地址补全", () => {
  it("没写协议自动补 https；完整端点截回 base；去尾斜杠", () => {
    expect(normalizeQuickBaseUrl("hub.example.com/v1")).toMatchObject({ ok: true, url: "https://hub.example.com/v1" });
    expect(normalizeQuickBaseUrl(" https://hub.example.com/v1/chat/completions ")).toMatchObject({ ok: true, url: "https://hub.example.com/v1" });
    expect(normalizeQuickBaseUrl("https://hub.example.com/v1/models/")).toMatchObject({ ok: true, url: "https://hub.example.com/v1" });
    expect(normalizeQuickBaseUrl("https://hub.example.com/v1/")).toMatchObject({ ok: true, url: "https://hub.example.com/v1" });
  });

  it("私网无协议补 http 并标记；公网 http 给友好拒绝", () => {
    expect(normalizeQuickBaseUrl("192.168.1.5:11434/v1")).toMatchObject({ ok: true, url: "http://192.168.1.5:11434/v1", privateHttp: true });
    const pub = normalizeQuickBaseUrl("http://hub.example.com/v1");
    expect(pub.ok).toBe(false);
    if (!pub.ok) expect(pub.message).toContain("https");
  });

  it("空/内嵌凭据/带参数都给人话，不甩原始报错", () => {
    for (const raw of ["", "https://user:pass@hub.example.com/v1", "https://hub.example.com/v1?api_key=x"]) {
      const r = normalizeQuickBaseUrl(raw);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message.length).toBeGreaterThan(8);
    }
  });
});

describe("parseQuickPaste 地址+Key 一整段拆分", () => {
  it("带标签/换行/Bearer 都拆得开", () => {
    expect(parseQuickPaste("地址：https://hub.example.com/v1\nKey：sk-abcdefgh12345678")).toEqual({
      baseUrl: "https://hub.example.com/v1",
      apiKey: "sk-abcdefgh12345678",
    });
    expect(parseQuickPaste("hub.example.com/v1 Bearer sk-abcdefgh12345678")).toEqual({
      baseUrl: "hub.example.com/v1",
      apiKey: "sk-abcdefgh12345678",
    });
  });

  it("普通单地址粘贴不误拆；拆不出 Key 绝不猜", () => {
    expect(parseQuickPaste("https://hub.example.com/v1")).toEqual({});
    expect(parseQuickPaste("https://hub.example.com/v1 备注一下")).toEqual({ baseUrl: "https://hub.example.com/v1" });
  });
});

describe("friendlyProbeError 失败友好文案", () => {
  it("四类错误各给标题+下一步", () => {
    expect(friendlyProbeError("auth", "鉴权失败", { hasKey: true }).title).toContain("Key");
    expect(friendlyProbeError("auth", "鉴权失败", { hasKey: false }).title).toContain("还没填 Key");
    expect(friendlyProbeError("rateLimited", null).title).toContain("限流");
    expect(friendlyProbeError("timeout", null).title).toContain("没回应");
    expect(friendlyProbeError("address", null).title).toContain("地址");
    expect(friendlyProbeError("unknown", "HTTP 404").title).toContain("路径");
    expect(friendlyProbeError(null, null).hint).toContain("先保存");
  });

  it("原始报错回显前脱敏 Key", () => {
    const f = friendlyProbeError("auth", "bad key sk-abcdefgh12345678", { hasKey: true });
    expect(f.detail).not.toContain("abcdefgh");
    expect(f.detail).toContain("sk-***");
  });
});

describe("deriveProviderName / 状态码 / 自检", () => {
  it("通用模板名换域名，手填名保留", () => {
    expect(deriveProviderName("https://hub.example.com/v1", "自定义服务（OpenAI 兼容，自填地址）", "自定义服务（OpenAI 兼容，自填地址）")).toBe("hub.example.com");
    expect(deriveProviderName("https://hub.example.com/v1", "我的服务", "自定义服务（OpenAI 兼容，自填地址）")).toBe("我的服务");
    expect(deriveProviderName("https://api.deepseek.com/v1", "", null)).toBe("api.deepseek.com");
  });

  it("401/404/429/522 等状态码人话翻译", () => {
    expect(friendlyProbeError("auth", "HTTP 401", { hasKey: true }).title).toContain("Key");
    expect(friendlyProbeError("unknown", "HTTP 404").title).toContain("404");
    expect(friendlyProbeError("rateLimited", "HTTP 429").title).toContain("限流");
    expect(friendlyProbeError("unknown", "HTTP 522").title).toContain("522");
    expect(friendlyProbeError("unknown", "HTTP 402").title).toContain("余额");
    expect(friendlyProbeError("unknown", "HTTP 503").title).toContain("503");
  });

  it("连通性自检清单：本地两项即时判，探测后拆 reach/models", () => {
    const before = selfCheckItems({ baseUrl: "", hasKey: false, probe: null });
    expect(before.map((x) => x.state)).toEqual(["todo", "todo", "todo", "todo"]);
    const auth = selfCheckItems({
      baseUrl: "https://hub.example.com/v1", hasKey: true,
      probe: { ok: false, errorKind: "auth", errorDetail: "HTTP 401", models: [] },
    });
    expect(auth.find((x) => x.id === "reach")?.state).toBe("ok"); // 已连上，问题在 Key
    expect(auth.find((x) => x.id === "key")?.state).toBe("bad");
    const ok = selfCheckItems({
      baseUrl: "hub.example.com/v1", hasKey: true,
      probe: { ok: true, errorKind: null, errorDetail: null, models: [{}, {}] },
    });
    expect(ok.every((x) => x.state === "ok")).toBe(true);
    expect(ok.find((x) => x.id === "models")?.hint).toContain("2 个模型");
  });
});
