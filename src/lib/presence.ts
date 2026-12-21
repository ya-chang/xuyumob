//! 作息状态推导（M2 审计⑦口径统一）：schedule 表示「清醒时段」——
//! 在时段内 = 清醒（绿点亮），时段外 = 休息（灰点），支持跨夜时段。
//! P01/P02/P05/P06 全部调用本文件，禁止页面各自解释语义（此前 P05 与其余页相反）。
//!
//! 定版语义（06 Demo）：作息是总开关——关闭 = 这位朋友没有作息，恒绿点、
//! 随时都能聊、永不进入休息；开启 = 按起床/睡觉时段走，休息时段灰点，
//! 并按子设置「休息时回复」决定回不回、怎么回。
//! 总开关与子设置目前是前端状态（localStorage per friend），不动后端接口、
//! 不入库、不进备份；后端落库后把读写换成接口即可，调用方签名不变。

export interface WakeSchedule {
  /** "HH:mm" 清醒开始 */
  wakeStart: string;
  /** "HH:mm" 清醒结束 */
  wakeEnd: string;
}

/** 休息时回复子设置：正常回复 / 困倦简短 / 不回（等在线再回）。 */
export type RestReplyMode = "normal" | "sleepy" | "offline";

const SCHEDULE_ON_PREFIX = "xuyu.presence.scheduleOn.";
const REST_REPLY_PREFIX = "xuyu.presence.restReply.";

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // localStorage 不可用（隐私模式等）时按默认值走
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 写入失败仅本次不记，不阻塞聊天
  }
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

/** 作息总开关（前端状态，默认开）。关 = 没有作息，恒绿点随时聊。 */
export function isScheduleOn(friendId: string): boolean {
  return storageGet(SCHEDULE_ON_PREFIX + friendId) !== "0";
}

export function setScheduleOn(friendId: string, on: boolean): void {
  storageSet(SCHEDULE_ON_PREFIX + friendId, on ? "1" : "0");
}

/** 休息时回复子设置（前端状态，默认 normal；仅作息开启时有意义）。 */
export function restReplyMode(friendId: string): RestReplyMode {
  const v = storageGet(REST_REPLY_PREFIX + friendId);
  return v === "sleepy" || v === "offline" ? v : "normal";
}

export function setRestReplyMode(friendId: string, mode: RestReplyMode): void {
  storageSet(REST_REPLY_PREFIX + friendId, mode);
}

/** 当前是否休息中：作息开启且不在清醒时段内。关作息恒为 false（恒绿点）。 */
export function isResting(friendId: string, schedule: WakeSchedule, now: Date = new Date()): boolean {
  return isScheduleOn(friendId) && !isAwake(schedule, now);
}

/** 作息文案（兼容保留；页面状态只用绿/灰点，不再展示文字）。 */
export function presenceLabel(schedule: WakeSchedule, now: Date = new Date()): string {
  return isAwake(schedule, now) ? "清醒" : "休息";
}
