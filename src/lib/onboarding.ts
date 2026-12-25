/** 首次启动引导完成标记（App 首帧判定与引导页共用；独立小模块，
 * 避免 App 为读标记把引导页整页打进首屏包）。
 *
 * 双写口径（1.0.14）：localStorage 只作同步快路径，后端 settings 表
 * 同键 "xuyu.onboarding.done" 为持久口径——settings 恒随全量备份
 * （crates/xuyu-engine backup.rs tables_for 含 settings、无键白名单），
 * 卸载重装后恢复备份即可直达消息，不再被引导拦。旧版只写 localStorage，
 * 升级用户由 App 冷启动把本地标记回填进 settings（见 App.tsx）。 */
import { api } from "./api";
import { STORAGE_KEYS } from "./storage-keys";

export const ONBOARDING_FLAG = STORAGE_KEYS.onboardingDone;

/** 同步快路径：本地标记已完成。存储不可用时默认 true，不重复打扰。 */
export const onboardingDone = (): boolean => {
  try {
    return localStorage.getItem(ONBOARDING_FLAG) === "1";
  } catch {
    return true; // 存储不可用时不重复打扰
  }
};

/** 标记完成：本地 + 后端 settings 双写。后端写失败不阻塞跳转，
 * 本地标记仍生效，下次冷启动回填重试。
 * 语义（2026-12-23）：看过/跳过/完成任一即完成——引导页一展示
 * 就调用本函数落标记，只自动出现一次，不以创建角色为门槛。 */
export const markOnboardingDone = (): void => {
  try {
    localStorage.setItem(ONBOARDING_FLAG, "1");
  } catch {
    // 本地写失败仍写后端，冷启动以 settings 为准
  }
  try {
    void api.settingSet?.(ONBOARDING_FLAG, "1").catch(() => undefined);
  } catch {
    // 后端不可用不阻塞，本地标记已生效
  }
};

/** 示例朋友种子签名（social_ops.rs seed_example_friend_if_needed 预置：
 * 名「小语（示例）」/分组「示例」/签名固定文案，未绑模型）。
 * 仅有种子朋友不算「已有数据」——全新安装照常走引导；
 * 改过名/分组/签名或绑过模型即视为真实使用。 */
const isSeedExampleFriend = (f: {
  name: string;
  groupName: string | null;
  signature: string | null;
  modelBound: boolean;
}): boolean =>
  f.name === "小语（示例）" &&
  f.groupName === "示例" &&
  f.signature === "这是示例朋友，可随时删除" &&
  !f.modelBound;

/**
 * 冷启动是否跳过引导直达消息：
 * - settings 已标记完成（备份恢复/重装回填）→ 跳过，并回写本地；
 * - 已有真实朋友（非仅种子）或任一模型服务商 → 跳过并双写标记
 *   （老数据/恢复数据不该再看引导）；
 * - 全新安装（仅种子朋友、无服务商、无标记）→ 不跳过，走引导；
 * - 读取失败 → 默认不打扰：本次直达消息但不落标记，下次冷启动再判。
 */
export const shouldSkipOnboarding = async (): Promise<boolean> => {
  try {
    const flag = await api.settingGet(ONBOARDING_FLAG);
    if (flag === "1") {
      markOnboardingDone();
      return true;
    }
    const [providers, friends] = await Promise.all([api.providerList(), api.friendList()]);
    if (providers.length > 0 || friends.some((f) => !isSeedExampleFriend(f))) {
      markOnboardingDone();
      return true;
    }
    return false;
  } catch {
    return true; // 读取失败默认不打扰（保留旧口径），不落标记
  }
};

/** 旧版仅本地标记的用户：把完成态回填进 settings，随下次备份带走。 */
export const backfillOnboardingFlag = async (): Promise<void> => {
  try {
    const flag = await api.settingGet(ONBOARDING_FLAG);
    if (flag !== "1") await api.settingSet(ONBOARDING_FLAG, "1");
  } catch {
    // 回填失败静默，下次冷启动重试
  }
};
