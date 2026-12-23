// 插件治理前端口径：信任分级由后端唯一判定（official=官方签名钉扎命中，
// verified=完整性签名有效但非官方，unverified=未签名/无效/被篡改），
// 前端只展示与执行受限模式，永不按作者名/市场字段自行提升等级。
import type { InstalledPluginInfo, PluginTrust } from "./api";

export type { PluginTrust };

/** 高风险挂点（与后端 plugin.rs HIGH_RISK_SLOTS 同口径）：常驻全局导航/顶栏、
 *  消息级动作、设置与市场等可信面入口。非 official 一律不注入。 */
export const HIGH_RISK_SLOTS: ReadonlySet<string> = new Set([
  "tabbar.slot",
  "topbar.slot",
  "message.actions",
  "settings.plugins",
  "market.theme-packs",
  "market.prompt-packs",
]);

export function isHighRiskSlot(slot: string): boolean {
  return HIGH_RISK_SLOTS.has(slot);
}

/** 插件信任等级：优先后端 trust；缺失（旧数据/测试桩）时按 verified 降级推导，
 *  推导上限 verified，绝不推导为 official。 */
export function pluginTrust(
  p: Pick<InstalledPluginInfo, "trust" | "verified">,
): PluginTrust {
  if (p.trust === "official" || p.trust === "verified" || p.trust === "unverified") {
    return p.trust;
  }
  return p.verified ? "verified" : "unverified";
}

/** 受限模式：非 official 即受限（禁高风险挂点、禁自动/批量更新）。 */
export function isRestricted(trust: PluginTrust): boolean {
  return trust !== "official";
}

/** 自动/批量更新仅 official；非 official 只能逐包手动更新。 */
export function autoUpdateAllowed(
  p: Pick<InstalledPluginInfo, "trust" | "verified" | "autoUpdateAllowed">,
): boolean {
  if (typeof p.autoUpdateAllowed === "boolean") return p.autoUpdateAllowed;
  return pluginTrust(p) === "official";
}

/** 挂点注入许可：official 全部；verified 仅低风险；unverified 全部不注入。 */
export function slotAllowed(trust: PluginTrust, slot: string): boolean {
  if (trust === "official") return true;
  if (trust === "verified") return !isHighRiskSlot(slot);
  return false;
}

export const TRUST_BADGE: Record<PluginTrust, string> = {
  official: "官方",
  verified: "已签名 · 受限",
  unverified: "未签名 · 受限",
};

/** 详情「来源与签名」文案：说清等级依据与受限面，不把自签名说成官方审核。 */
export function trustDetailText(trust: PluginTrust): string {
  switch (trust) {
    case "official":
      return "官方签名校验通过，可使用全部入口并自动更新";
    case "verified":
      return "签名有效（内容未被篡改）但非官方，受限模式：高风险入口不注入、不自动更新，需逐包手动更新";
    case "unverified":
      return "未签名或签名无效，受限模式：入口不注入、不自动更新；主题/提示词/表情等资产仍按声明权限本地运行";
  }
}
