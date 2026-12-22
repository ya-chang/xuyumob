/**
 * M7 代码质量：ChatPage 的纯函数文本渲染/格式化抽离（零业务行为变化）。
 * 轻量富文本：``` 代码块 / 行内 `code` / **粗体** / 换行（审计⑩ Markdown 轻支持），
 * 并叠加 M7 表情包（用户素材「表情.zip」）的包内表情字符 → GIF 内联映射。
 */
import type { ReactNode } from "react";

import { STICKER_BY_CHAR } from "./stickers";

export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/** 表情包内联：文本中的包内表情字符映射为 GIF（28px，随行基线）。 */
function renderTextWithStickers(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = "";
  let n = 0;
  for (const ch of text) {
    const url = STICKER_BY_CHAR.get(ch);
    if (url) {
      if (buf) {
        out.push(buf);
        buf = "";
      }
      out.push(
        <img
          key={`${keyPrefix}-s${n++}`}
          className="msg-sticker-inline"
          src={url}
          alt={ch}
          width={28}
          height={28}
          loading="lazy"
          decoding="async"
        />,
      );
    } else {
      buf += ch;
    }
  }
  if (buf) out.push(buf);
  return out;
}

export function renderRich(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const segments = text.split(/```/);
  segments.forEach((seg, i) => {
    if (i % 2 === 1) {
      nodes.push(
        <pre className="msg-code" key={`code-${i}`}>
          <code>{seg.replace(/^\w*\n/, "")}</code>
        </pre>,
      );
      return;
    }
    seg.split("\n").forEach((line, j) => {
      const parts: ReactNode[] = [];
      let rest = line;
      let key = 0;
      while (rest.length > 0) {
        const m = rest.match(/\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s]+)/);
        if (!m || m.index == null) {
          parts.push(...renderTextWithStickers(rest, `p${i}-${j}-${key}`));
          break;
        }
        if (m.index > 0) parts.push(...renderTextWithStickers(rest.slice(0, m.index), `q${i}-${j}-${key}`));
        if (m[1] != null) parts.push(<strong key={key++}>{m[1]}</strong>);
        else if (m[2] != null) parts.push(<code className="msg-inline-code" key={key++}>{m[2]}</code>);
        else if (m[4] != null) {
          // 审计⑧（M3）：Markdown 链接渲染为可点链接
          parts.push(
            <a className="msg-link" href={m[4]} target="_blank" rel="noopener noreferrer" key={key++} data-testid="msg-link">
              {m[3]}
            </a>,
          );
        } else {
          parts.push(
            <a className="msg-link" href={m[5]} target="_blank" rel="noopener noreferrer" key={key++} data-testid="msg-link">
              {m[5]}
            </a>,
          );
        }
        rest = rest.slice(m.index + m[0].length);
      }
      nodes.push(
        <span className="msg-line" key={`t-${i}-${j}`}>
          {parts}
          {j < seg.split("\n").length - 1 ? <br /> : null}
        </span>,
      );
    });
  });
  return nodes;
}
