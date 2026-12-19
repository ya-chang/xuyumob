//! 作息状态推导（M2 审计⑦口径统一）：schedule 表示「清醒时段」——
//! 在时段内 = 清醒（绿点亮），时段外 = 休息（灰点），支持跨夜时段。
//! P01/P02/P05/P06 全部调用本文件，禁止页面各自解释语义（此前 P05 与其余页相反）。

export interface WakeSchedule {
  /** "HH:mm" 清醒开始 */
  wakeStart: string;
  /** "HH:mm" 清醒结束 */
  wakeEnd: string;
}

function minutesOf(hhmm: string, fallback: number): number {
  const [h, m] = (hhmm ?? "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
  return (h || 0) * 60 + (m || 0);
}

/** 当前是否清醒（作息时段驱动，非在线状态；支持跨夜时段）。 */
export function isAwake(schedule: WakeSchedule, now: Date = new Date()): boolean {
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = minutesOf(schedule.wakeStart, 8 * 60);
  const end = minutesOf(schedule.wakeEnd, 22 * 60);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 作息文案（辅助说明，不承诺真人在线）。 */
export function presenceLabel(schedule: WakeSchedule, now: Date = new Date()): string {
  return isAwake(schedule, now) ? "清醒" : "休息";
}
