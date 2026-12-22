// UI 重做轮 M6U-B：数字输入校验——非法输入回退空串，越界值在失焦时夹取到 [min, max]。
export function clampNumStr(raw: string, min: number, max: number): string {
  const t = raw.trim();
  if (t === "") return "";
  const n = Number(t);
  if (!Number.isFinite(n)) return "";
  return String(Math.min(max, Math.max(min, n)));
}

/**
 * Token 数字统一格式（全仓唯一口径，1.0.14 起 1024 进制）：
 * <1024 原样整数；≥1024 → K（262144 → 256K，与模型窗口标注一致），
 * 再上 M/G/T；一位小数、尾零去掉。null/undefined → —。
 * 只用于展示；输入框里的可编辑值保持原始数字。
 */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n < 0 ? "-" : "";
  let v = Math.abs(n);
  const units = ["", "K", "M", "G", "T"];
  let i = 0;
  // 进位边界：1023.95K 一位小数会舍成 1024.0K，必须升档为 1M（1023.95 同理升 1K）
  while (v >= 1023.95 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  if (i === 0) return `${sign}${Math.round(v)}`;
  const t = v.toFixed(1);
  return `${sign}${t.endsWith(".0") ? t.slice(0, -2) : t}${units[i]}`;
}
