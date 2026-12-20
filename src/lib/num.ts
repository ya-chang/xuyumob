// UI 重做轮 M6U-B：数字输入校验——非法输入回退空串，越界值在失焦时夹取到 [min, max]。
export function clampNumStr(raw: string, min: number, max: number): string {
  const t = raw.trim();
  if (t === "") return "";
  const n = Number(t);
  if (!Number.isFinite(n)) return "";
  return String(Math.min(max, Math.max(min, n)));
}
