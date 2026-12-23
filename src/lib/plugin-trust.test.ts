import { describe, expect, it } from "vitest";
import {
  autoUpdateAllowed,
  isHighRiskSlot,
  isRestricted,
  pluginTrust,
  slotAllowed,
  trustDetailText,
  TRUST_BADGE,
} from "./plugin-trust";

describe("插件治理信任分级（前端执行口径）", () => {
  it("等级以后端为准；缺失时只降级推导，永不推导为 official", () => {
    expect(pluginTrust({ trust: "official", verified: true })).toBe("official");
    expect(pluginTrust({ trust: "unverified", verified: true })).toBe("unverified");
    expect(pluginTrust({ verified: true })).toBe("verified");
    expect(pluginTrust({ verified: false })).toBe("unverified");
  });

  it("受限模式：非 official 禁高风险挂点；unverified 全部不注入", () => {
    for (const slot of ["tabbar.slot", "topbar.slot", "message.actions", "settings.plugins", "market.theme-packs", "market.prompt-packs"]) {
      expect(isHighRiskSlot(slot)).toBe(true);
      expect(slotAllowed("official", slot)).toBe(true);
      expect(slotAllowed("verified", slot)).toBe(false);
      expect(slotAllowed("unverified", slot)).toBe(false);
    }
    for (const slot of ["chat.attach", "chat.emoji", "mine.entries", "moments.compose"]) {
      expect(slotAllowed("verified", slot)).toBe(true);
      expect(slotAllowed("unverified", slot)).toBe(false);
    }
    expect(isRestricted("official")).toBe(false);
    expect(isRestricted("verified")).toBe(true);
    expect(isRestricted("unverified")).toBe(true);
  });

  it("自动/批量更新仅 official，后端字段优先", () => {
    expect(autoUpdateAllowed({ trust: "official", verified: true })).toBe(true);
    expect(autoUpdateAllowed({ trust: "verified", verified: true })).toBe(false);
    expect(autoUpdateAllowed({ trust: "unverified", verified: false })).toBe(false);
    expect(autoUpdateAllowed({ trust: "official", verified: true, autoUpdateAllowed: false })).toBe(false);
  });

  it("徽标与详情文案区分三级，不把自签名说成官方", () => {
    expect(TRUST_BADGE.official).toBe("官方");
    expect(TRUST_BADGE.verified).toContain("受限");
    expect(TRUST_BADGE.unverified).toContain("未签名");
    expect(trustDetailText("verified")).toContain("非官方");
    expect(trustDetailText("verified")).toContain("不自动更新");
    expect(trustDetailText("unverified")).toContain("入口不注入");
    expect(trustDetailText("official")).toContain("官方签名");
  });
});
