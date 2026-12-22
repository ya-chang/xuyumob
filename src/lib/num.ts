// UI 重做轮 M6U-B：数字输入校验——非法输入回退空串，越界值在失焦时夹取到 [min, max]。
export function clampNumStr(raw: string, min: number, max: number): string {
  const t = raw.trim();
  if (t === "") return "";
  const n = Number(t);
  if (!Number.isFinite(n)) return "";
  return String(Math.min(max, Math.max(min, n)));
}

/**
 * Token 数字统一格式（全仓唯一口径）：≥100万 → 1.2M，≥1000 → 12.3K，
 * 小于 1000 原样整数；一位小数、尾零去掉（1M / 128K）。null/undefined → —。
 * 只用于展示；输入框里的可编辑值保持原始数字。
 */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const trim = (v: number) => {
    const t = v.toFixed(1);
    return t.endsWith(".0") ? t.slice(0, -2) : t;
  };
  // 进位边界：999,999 一位小数会舍成 1000.0K，必须升档为 1M（999.9 同理升 1K）
  if (abs >= 999_950) return `${sign}${trim(abs / 1_000_000)}M`;
  if (abs >= 999.5) return `${sign}${trim(abs / 1_000)}K`;
  return `${sign}${Math.round(abs)}`;
}
