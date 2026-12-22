/** 首次启动引导完成标记（App 首帧判定与引导页共用；独立小模块，
 * 避免 App 为读标记把引导页整页打进首屏包）。 */
export const ONBOARDING_FLAG = "xuyu.onboarding.done";

export const onboardingDone = (): boolean => {
  try {
    return localStorage.getItem(ONBOARDING_FLAG) === "1";
  } catch {
    return true; // 存储不可用时不重复打扰
  }
};
