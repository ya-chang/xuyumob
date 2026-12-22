/** 减少这类动态的本机记录（审计修复 B 组自 MomentPages 抽出，供 Tab 信息流
 * 与动态二级页共用同一 key，不把二级页整页拖进首屏包）。 */
import type { MomentRow } from "./api";

/** 减少这类动态（定版 sheet-momentact）：按作者本机记录，信息流/列表/详情统一过滤，可恢复。
 *  集成轮已接 TabPages 动态信息流（读同一 key）。 */
export const REDUCED_AUTHORS_KEY = "xuyu.moments.reducedAuthors";
export function reducedAuthors(): string[] {
  try {
    const raw = localStorage.getItem(REDUCED_AUTHORS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function reduceAuthor(authorKey: string): void {
  try {
    const next = [...new Set([...reducedAuthors(), authorKey])];
    localStorage.setItem(REDUCED_AUTHORS_KEY, JSON.stringify(next));
  } catch {
    // 存储失败仅本次提示
  }
}
export function clearReducedAuthors(): void {
  try {
    localStorage.removeItem(REDUCED_AUTHORS_KEY);
  } catch {
    // 忽略
  }
}
export function momentAuthorKey(m: MomentRow): string {
  return m.authorFriendId ?? "me";
}

