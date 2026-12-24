// 1.0.24 两插件链路审计：semver 预发布、官方徽标防冒充、市场条目规范化。
import { describe, expect, it } from "vitest";
import { compareSemver, isOfficialAuthor, needsReinstall, normalizeMarketItems } from "./PluginCenterPage";

describe("compareSemver", () => {
  it("预发布版小于正式版，不误报更新", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0", "1.0.0-alpha")).toBeGreaterThan(0);
    expect(compareSemver("1.2.0", "1.10.0")).toBeLessThan(0);
    expect(compareSemver("v1.2", "1.2.0")).toBe(0);
    expect(compareSemver("1.2.0+build5", "1.2.0")).toBe(0);
  });
});

describe("isOfficialAuthor", () => {
  const official = {
    author: "絮语官方",
    downloadUrl: "https://github.com/ya-chang/xuyumob/releases/download/v1.0.24/liquid-glass.xuyu-plugin",
  };
  it("市场官方域 + 官方作者才挂徽标", () => {
    expect(isOfficialAuthor(official, true)).toBe(true);
    expect(isOfficialAuthor({ ...official, downloadUrl: "https://evil.example/x.xuyu-plugin" }, true)).toBe(false);
    expect(isOfficialAuthor({ ...official, downloadUrl: "https://github.com/other/x/releases/x" }, true)).toBe(false);
    expect(isOfficialAuthor(official, false)).toBe(false);
    expect(isOfficialAuthor({ author: "絮语官方", trust: "official" }, false)).toBe(true);
  });
});

describe("normalizeMarketItems", () => {
  it("丢弃坏条目/重复 id，字段兜底，previewUrl 只认 https", () => {
    const sha = "a".repeat(64);
    const out = normalizeMarketItems([
      { id: "a", name: "A", version: "1", kind: "theme", downloadUrl: "https://x/a", sha256: sha, previewUrl: "http://evil/x.png" },
      { id: "a", name: "dup", version: "2", kind: "theme", downloadUrl: "https://x/a", sha256: sha },
      { id: "b", name: "B", version: "1", kind: "theme", downloadUrl: "https://x/b", sha256: "bad" },
      { id: "c", version: "1", kind: "theme", downloadUrl: "https://x/c", sha256: sha },
      null,
      "junk",
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].author).toBe("");
    expect(out[0].description).toBe("");
    expect(out[0].permissions).toEqual([]);
    expect(out[0].previewUrl).toBeUndefined();
  });
});

describe("needsReinstall（1.0.26 未签名同版重装修复）", () => {
  const unsigned = { trust: "unverified" as const, verified: false, version: "1.0.0" };
  it("未签名 + 市场同版/更高 → 给重装入口", () => {
    expect(needsReinstall(unsigned, { version: "1.0.0" })).toBe(true);
    expect(needsReinstall(unsigned, { version: "1.0.1" })).toBe(true);
  });
  it("已签名/官方/无市场源/市场更旧 → 不给", () => {
    expect(needsReinstall({ trust: "verified", verified: true, version: "1.0.0" }, { version: "1.0.0" })).toBe(false);
    expect(needsReinstall({ trust: "official", verified: true, version: "1.0.0" }, { version: "1.0.0" })).toBe(false);
    expect(needsReinstall(unsigned, undefined)).toBe(false);
    expect(needsReinstall(unsigned, { version: "0.9.0" })).toBe(false);
  });
  it("旧数据无 trust 时按 verified 字段推导，不误判", () => {
    expect(needsReinstall({ verified: false, version: "1.0.0" } as never, { version: "1.0.0" })).toBe(true);
    expect(needsReinstall({ verified: true, version: "1.0.0" } as never, { version: "1.0.0" })).toBe(false);
  });
});
