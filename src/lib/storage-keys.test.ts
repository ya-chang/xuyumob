import { describe, expect, it } from "vitest";
import { STORAGE_KEYS, storageGet, storageRemove, storageSet } from "./storage-keys";

// 批次D：键字符串是存量数据契约，改名=丢数据，此表逐字锁定收编前字面量。
describe("STORAGE_KEYS 注册表", () => {
  it("键字符串与收编前逐字相同", () => {
    expect(STORAGE_KEYS).toEqual({
      theme: "xuyu.theme",
      chatBgPrefix: "xuyu.theme.chatBg.",
      packVarsPrefix: "xuyu.theme.packVars.",
      packOrder: "xuyu.theme.packOrder",
      packId: "xuyu.theme.packId",
      packVariantPrefix: "xuyu.theme.variant.",
      onboardingDone: "xuyu.onboarding.done",
      presenceScheduleOnPrefix: "xuyu.presence.scheduleOn.",
      presenceRestReplyPrefix: "xuyu.presence.restReply.",
      pluginScopePrefix: "xuyu.plugin.scope.",
      pluginTabbarPrefix: "xuyu.plugin.tabbar.",
      pluginRegistryCache: "xuyu.plugins.registryCache",
    });
  });
  it("无重复键", () => {
    const vals = Object.values(STORAGE_KEYS);
    expect(new Set(vals).size).toBe(vals.length);
  });
  it("安全读写删往返", () => {
    expect(storageSet("xuyu.test.k", "v")).toBe(true);
    expect(storageGet("xuyu.test.k")).toBe("v");
    storageRemove("xuyu.test.k");
    expect(storageGet("xuyu.test.k")).toBeNull();
  });
});
