// 批次D localStorage 注册表：全 App 本地键的唯一登记处。
// 键字符串与收编前逐字相同（存量数据零迁移）；新键必须先在此登记，
// 禁止页面/模块再散写字面量。settings 表键（后端）不在此列。

export const STORAGE_KEYS = {
  /** 主题配置 JSON（theme.ts，另有 settings 镜像） */
  theme: "xuyu.theme",
  /** 聊天背景路径键前缀 + friendId（"global" 为全局） */
  chatBgPrefix: "xuyu.theme.chatBg.",
  /** 主题包变量快照前缀 + packId */
  packVarsPrefix: "xuyu.theme.packVars.",
  /** 已启用主题包顺序 JSON（运行时副本，settings 为持久口径） */
  packOrder: "xuyu.theme.packOrder",
  /** 最近启用主题包 id */
  packId: "xuyu.theme.packId",
  /** 主题包变体前缀 + packId */
  packVariantPrefix: "xuyu.theme.variant.",
  /** 首次引导完成标记（另有 settings 同键双写） */
  onboardingDone: "xuyu.onboarding.done",
  /** 作息总开关镜像前缀 + friendId（后端 schedule 为准） */
  presenceScheduleOnPrefix: "xuyu.presence.scheduleOn.",
  /** 休息时回复镜像前缀 + friendId */
  presenceRestReplyPrefix: "xuyu.presence.restReply.",
  /** 插件启用范围镜像前缀 + pluginId（settings 为准） */
  pluginScopePrefix: "xuyu.plugin.scope.",
  /** 插件底栏显示镜像前缀 + pluginId（settings 为准） */
  pluginTabbarPrefix: "xuyu.plugin.tabbar.",
  /** 插件市场 registry 缓存 {at, sourceUrl, items} */
  pluginRegistryCache: "xuyu.plugins.registryCache",
} as const;

export type StorageKeyName = keyof typeof STORAGE_KEYS;

/** 安全读：存储不可用（隐私模式等）返回 null，不抛。 */
export function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
/** 安全写：失败（配额满等）静默，返回是否成功，调用方按需提示。 */
export function storageSet(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}
/** 安全删：失败静默。 */
export function storageRemove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* 忽略 */ }
}
