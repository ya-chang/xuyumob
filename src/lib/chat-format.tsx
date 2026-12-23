/**
 * M7 代码质量：ChatPage 的纯函数文本渲染/格式化抽离（零业务行为变化）。
 * 轻量富文本：``` 代码块 / 行内 `code` / **粗体** / 分隔线 --- / 标题 / 列表 / 引用
 * （审计⑩ Markdown 轻支持，1.0.18 扩展块级符号，不引重型 Markdown 库），
 * 并叠加 M7 表情包（用户素材「表情.zip」）的包内表情字符 → GIF 内联映射。
 */
import type { ReactNode } from "react";

import { STICKER_BY_CHAR } from "./stickers";

/** 重试提示文案：连接不稳正在重试（第 n/m 次），等待秒数向上取整、至少 1 秒。 */
export function retryHintText(notice: {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}): string {
  const secs = Math.max(1, Math.ceil(notice.delayMs / 1000));
  return `${notice.reason}，${secs} 秒后自动重试（第 ${notice.attempt}/${notice.maxAttempts} 次）…`;
}

export function fmtTime(ms: number): string {
  // NaN/Infinity/超界时间戳兜底为空，不渲染「NaN:NaN」。
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/** 表情包内联：文本中的包内表情字符映射为 GIF（20px 行内小尺寸，随行基线，不撑行高）。 */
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
          width={20}
          height={20}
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

/**
 * 解析结果 LRU 缓存：气泡 memo 的 memoKey（busy 等）变化会整列重渲染，
 * 同文重复解析是纯浪费。节点不可变可跨父级复用；上限 128 条、单条 ≤4000 字，
 * 流式中间文本只会轮换缓存不会无限增长。
 */
const RICH_CACHE_MAX = 128;
const richCache = new Map<string, ReactNode[]>();

export function renderRich(text: string): ReactNode[] {
  if (text === "") return [""];
  const cacheable = text.length <= 4000;
  if (cacheable) {
    const hit = richCache.get(text);
    if (hit) {
      richCache.delete(text);
      richCache.set(text, hit);
      return hit;
    }
  }
  const nodes = parseRich(text);
  if (cacheable) {
    richCache.set(text, nodes);
    if (richCache.size > RICH_CACHE_MAX) {
      const oldest = richCache.keys().next().value;
      if (oldest != null) richCache.delete(oldest);
    }
  }
  return nodes;
}

/**
 * 段落处理（1.0.14）：模型常把表情单独成行/成段，行内小图不独占段——
 * 纯表情行并入上一行（首行则并入下一行）；首尾空行去掉，连续空行压成一行。
 */
function mergeStickerOnlyLines(raw: string[]): string[] {
  const isStickerOnly = (line: string) => {
    const t = line.trim();
    return t.length > 0 && [...t].every((ch) => ch === " " || STICKER_BY_CHAR.has(ch));
  };
  const out: string[] = [];
  let pendingPrefix = "";
  for (const line of raw) {
    if (isStickerOnly(line)) {
      const t = line.trim();
      if (out.length > 0 && out[out.length - 1].trim() !== "") out[out.length - 1] += t;
      else pendingPrefix += t;
      continue;
    }
    out.push(pendingPrefix ? pendingPrefix + line : line);
    pendingPrefix = "";
  }
  if (pendingPrefix) out.push(pendingPrefix);
  // 首尾空行去掉；连续空行压成一行
  const trimmed: string[] = [];
  for (const line of out) {
    if (line.trim() === "" && (trimmed.length === 0 || trimmed[trimmed.length - 1].trim() === "")) continue;
    trimmed.push(line);
  }
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return trimmed;
}


/**
 * 预览类纯文本（1.0.18）：长按预览/引用块/引用条/搜索片段/朗读/通知共用，
 * 剥离 Markdown 标记只留可读文字；复制仍用原文（调用方不要拿本函数结果复制）。
 */
export function plainTextPreview(text: string): string {
  return text
    .replace(/```[\w-]*\n?/g, "")
    .split("\n")
    .map((line) => {
      const l = line.trim();
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(l)) return "";
      return l
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s?/, "")
        .replace(/^([-*+]|\d{1,3}[.)])\s+/, "");
    })
    .join("\n")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseRich(text: string): ReactNode[] {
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
    const lines = mergeStickerOnlyLines(seg.split("\n"));
    lines.forEach((rawLine, j) => {
      // 1.0.18 块级轻渲染：分隔线/标题/列表/引用行先剥标记再走行内渲染，
      // 不放大字号、不做嵌套列表，保持气泡字阶（简洁/轻量化）。
      const trimmed = rawLine.trim();
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        nodes.push(
          <span
            key={`hr-${i}-${j}`}
            aria-hidden="true"
            style={{ display: "block", borderTop: "1px solid var(--line, rgba(0,0,0,0.12))", margin: "6px 0" }}
          />,
        );
        return;
      }
      let line = rawLine;
      let blockKind: "heading" | "list" | "quote" | null = null;
      let listMarker = "";
      const heading = trimmed.match(/^#{1,6}\s+(.*)$/);
      const list = trimmed.match(/^([-*+]|\d{1,3}[.)])\s+(.*)$/);
      const quote = trimmed.match(/^>\s?(.*)$/);
      if (heading) { blockKind = "heading"; line = heading[1]; }
      else if (list) {
        blockKind = "list";
        listMarker = /^\d/.test(list[1]) ? `${list[1].replace(/[.)]$/, "")}. ` : "• ";
        line = list[2];
      } else if (quote) { blockKind = "quote"; line = quote[1]; }
      const parts: ReactNode[] = [];
      let rest = line;
      let key = 0;
      while (rest.length > 0) {
        const m = rest.match(/\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s]+)/);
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
          // 裸链接尾随的中英文标点不属于 URL（「看 https://x.com。」句号剥回正文）
          const trimmed = m[5].replace(/[，。！？、；：,.!?;:'"”’）】》]+$/, "");
          const bare = /^https?:\/\/[^/]/.test(trimmed) ? trimmed : m[5];
          parts.push(
            <a className="msg-link" href={bare} target="_blank" rel="noopener noreferrer" key={key++} data-testid="msg-link">
              {bare}
            </a>,
          );
          rest = rest.slice(m.index + bare.length);
          continue;
        }
        rest = rest.slice(m.index + m[0].length);
      }
      const inner = blockKind === "heading" ? <strong>{parts}</strong> : <>{listMarker}{parts}</>;
      nodes.push(
        <span
          className="msg-line"
          key={`t-${i}-${j}`}
          style={
            blockKind === "list"
              ? { display: "block", paddingLeft: "1em", textIndent: "-1em" }
              : blockKind === "quote"
                ? { display: "block", opacity: 0.75 }
                : undefined
          }
        >
          {inner}
          {j < lines.length - 1 && blockKind == null ? <br /> : null}
        </span>,
      );
    });
  });
  return nodes;
}
