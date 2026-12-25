/** 批次C-30 搜索高亮：把命中片段切成 {text,hit} 段，调用方渲染 <mark>，不拼 HTML 防注入。 */
export interface HighlightPart { text: string; hit: boolean }

export function highlightParts(text: string, query: string): HighlightPart[] {
  const q = query.trim().toLowerCase();
  if (!q || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const parts: HighlightPart[] = [];
  let i = 0;
  for (;;) {
    const at = lower.indexOf(q, i);
    if (at < 0) break;
    if (at > i) parts.push({ text: text.slice(i, at), hit: false });
    parts.push({ text: text.slice(at, at + q.length), hit: true });
    i = at + q.length;
  }
  if (i < text.length) parts.push({ text: text.slice(i), hit: false });
  return parts.length ? parts : [{ text, hit: false }];
}
