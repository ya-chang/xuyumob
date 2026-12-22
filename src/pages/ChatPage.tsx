import { Sheet } from "../components/Sheet";
import { SelectSheet } from "../components/SelectSheet";
import { useToast } from "../hooks/useToast";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import {
  api,
  appApi,
  chatApi,
  inQuietHours,
  onChatEvent,
  pluginApi,
  socialApi,
  SETTING_KEYS,
  type ChatFinishedEvent,
  type ChatInitView,
  type ChatMessageRow,
  type ChatStreamEvent,
  type CompressResult,
} from "../lib/api";
import { goBack, navigate, useNav } from "../lib/router";
import {
  normalizeSoundChoice,
  normalizeTtsVoice,
  playChoiceSound,
  speakWithVoice,
  vibrateIfEnabled,
  type SoundChoice,
  type TtsVoice,
} from "../lib/notify";
import { takeChatAnchor } from "../lib/nav-hint";
import { chatBgCssAsync, onChatBgChanged } from "../lib/theme";
import { displayName } from "../lib/display";
import { formatTokens } from "../lib/num";
import { PluginSlot } from "../components/PluginSlot";
import { avatarColor } from "../components/Avatar";
import {
  isRestingEnabled,
  normalizeRestReply,
  restReplyOverride,
  scheduleOnOverride,
  setRestReplyMode,
  setScheduleOn,
  type RestReplyMode,
} from "../lib/presence";
import { STICKERS, stickerDataUrl } from "../lib/stickers";
import { fmtTime, renderRich } from "../lib/chat-format";
import { m9Api } from "../lib/api";
import type { ContextUsageView, MemoryEntryView, MemoryLayerStatsView, PromptPackView } from "../lib/api";
import { compressImage } from "../lib/image";
import { FILE_LIMITS, fileTooLarge } from "../lib/file-limit";

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 气泡朗读：与设置页试听同一口径（notify.speakWithVoice 按 tts.voice 调音调并尽量选匹配系统声音）。 */
function speak(text: string, rate = 1, voice: TtsVoice = "default"): boolean {
  return speakWithVoice(text, { rate, voice, lang: "zh-CN" });
}

/** 定版：单条消息上限 2000 字（前端硬上限，超限截断并提示，不静默丢字）。 */
export const MAX_MESSAGE_CHARS = 2000;
/** 记忆注入上限（仅记忆三层，不含人设/提示词包/历史；后端分层字段未返回时只作口径说明）。 */
export const MEMORY_INJECT_CAP = 600;

export function contextLevel(used: number | null, window: number | null): "normal" | "warn" | "danger" {
  if (used == null || !window) return "normal";
  const ratio = used / window;
  return ratio > 0.9 ? "danger" : ratio > 0.7 ? "warn" : "normal";
}

/** 定版日分隔（Demo .daysep「昨天 22:14」「今天 21:30」）：按自然日分隔，
 *  标签为该日首条消息的日期称呼 + 时刻；同日不再插分隔。 */
export function dayDividerLabel(ms: number, now: Date = new Date()): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hh}:${mm}`;
  const year = d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/** 朋友名片消息正文（附件面板真发，落库为普通文本，气泡按此前缀渲染名片形）。 */
export const FRIEND_CARD_PREFIX = "[朋友名片] ";


function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
  } catch { return false; }
}

/** 聊天页图标统一走 Lucide Icon 组件（素材包实际用到的图标已补齐 assets/icons）；
 *  仅「停止」保留实心方块（生成中状态语义，细线 square 辨识度不足）。 */
function InlineIcon({ kind, size = 22 }: { kind: "mic" | "camera" | "file" | "pin" | "plus-circle" | "arrow-up" | "copy" | "volume" | "trash" | "stop"; size?: number }): ReactElement {
  if (kind === "stop") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />
      </svg>
    );
  }
  return <Icon name={kind} size={size} />;
}

/** Demo 头像：彩色底 + 白首字（36 圆角 10）。取色与列表同源（TabPages.avatarColor），同名同色。 */
function MsgAvatarPlaceholder({ name, mine }: { name: string; mine?: boolean }): ReactElement {
  return (
    <span
      className="msg-avatar msg-avatar--placeholder"
      style={{ background: mine ? "#4e5f75" : avatarColor(name) }}
      aria-hidden="true"
    >
      {mine ? "我" : name.trim().slice(0, 1) || "友"}
    </span>
  );
}

interface SpeechRecognitionLike {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: (() => void) | null; onend: (() => void) | null;
  start: () => void; stop: () => void; abort: () => void;
}
function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const g = globalThis as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

/** P14（M4 审计① P1）：聊天页真实消费的偏好（开关改变行为，不再是摆设）。 */
export interface ChatPrefs {
  enterSend: boolean;
  splitPace: "fast" | "normal" | "slow";
  ttsRate: number;
  ttsVoice: TtsVoice;
  notifyEnabled: boolean;
  notifySound: boolean;
  soundChoice: SoundChoice;
  vibrate: boolean;
  quietStart: string;
  quietEnd: string;
}

export const DEFAULT_CHAT_PREFS: ChatPrefs = {
  enterSend: true,
  splitPace: "normal",
  ttsRate: 1,
  ttsVoice: "default",
  notifyEnabled: true,
  // 1.0.14：提示音总开关默认关（设置页同口径）；振动默认开（设置页文案明示）
  notifySound: false,
  soundChoice: "dingdong",
  vibrate: true,
  quietStart: "23:00",
  quietEnd: "08:00",
};

/** 分条呈现间隔（ms）：P14「分条回复节奏」消费点。 */
export function splitRevealDelay(pace: ChatPrefs["splitPace"]): number {
  return pace === "fast" ? 120 : pace === "slow" ? 600 : 300;
}

/** 气泡内引用块数据。后端 meta.quote 带 id/作者（M9③ 发送时传入），
 *  原消息删除后后端补 quoteDeleted；旧消息缺 id 时按文本匹配原消息。 */
interface BubbleQuote {
  text: string;
  id: string | null;
  role: string | null;
  deleted: boolean;
}

/** 附件标记（后端 meta.attach）：image/camera/file/location/voice 专用气泡渲染数据源。 */
export interface AttachMeta {
  kind: string;
  name?: string;
  size?: number;
  durationSecs?: number | null;
}

export function parseAttachMeta(metaJson: string | null): AttachMeta | null {
  if (!metaJson) return null;
  try {
    const a = (JSON.parse(metaJson) as { attach?: AttachMeta }).attach;
    return a && typeof a.kind === "string" ? a : null;
  } catch {
    return null;
  }
}

/** 附件/语音消息的文本标签（引用、长按预览、复制口径）：不把 data URL 摆上屏。 */
export function attachLabel(row: Pick<ChatMessageRow, "content" | "contentType" | "meta">): string | null {
  const a = parseAttachMeta(row.meta);
  const kind = row.contentType === "voice" ? "voice" : row.contentType === "image" ? "image" : a?.kind;
  switch (kind) {
    case "voice": return `[语音]${a?.durationSecs ? ` ${Math.round(a.durationSecs)} 秒` : ""}`;
    case "image": case "camera": return "[图片]";
    case "file": return `[文件] ${a?.name ?? ""}`.trim();
    case "location": return `[位置] ${a?.name ?? ""}`.trim();
    default: return null;
  }
}

interface Bubble {
  row: ChatMessageRow;
  chunks: string[];
  thinking: string | null;
  quote: BubbleQuote | null;
  attach: AttachMeta | null;
}

function toBubble(row: ChatMessageRow): Bubble {
  let thinking: string | null = null;
  let quote: BubbleQuote | null = null;
  try {
    const meta = row.meta
      ? (JSON.parse(row.meta) as {
          thinking?: string;
          quote?: string;
          quoteId?: string;
          quoteRole?: string;
          quoteDeleted?: boolean;
          deleted?: boolean;
        })
      : null;
    thinking = meta?.thinking ?? null;
    if (meta?.quote) {
      quote = {
        text: meta.quote,
        id: meta.quoteId ?? null,
        role: meta.quoteRole ?? null,
        deleted: meta.quoteDeleted === true || meta.deleted === true,
      };
    }
  } catch {
    thinking = null;
    quote = null;
  }
  return { row, chunks: [row.content], thinking, quote, attach: parseAttachMeta(row.meta) };
}

/** 拍一拍后缀即时镜像（后端 schedule.patSuffix 为准，init 校准、失焦落库）。 */
const PAT_SUFFIX_PREFIX = "xuyu.chat.patSuffix.";
const DEFAULT_PAT_SUFFIX = "的肩膀";

function readPatSuffix(friendId: string): string {
  try {
    return localStorage.getItem(PAT_SUFFIX_PREFIX + friendId) ?? DEFAULT_PAT_SUFFIX;
  } catch {
    return DEFAULT_PAT_SUFFIX;
  }
}

function writePatSuffix(friendId: string, suffix: string): void {
  try {
    localStorage.setItem(PAT_SUFFIX_PREFIX + friendId, suffix);
  } catch {
    // 写入失败仅本次不记
  }
}

// ---------------------------------------------------------------------------
// 消息气泡
// ---------------------------------------------------------------------------

/** 审计④（M3）：判断第 i 条是否其回复组（replyGroupId）的组末行——「服务商未返回用量」只在组末显示一次。 */
/** 1.0.12：消息永远时间正序（后端 DESC 分页返回，前端再按 createdAt/rowId 升序兜底，
 *  新回复恒在底部；同毫秒用 rowId 定序，乐观行 rowId=0 靠 createdAt 排）。 */
function sortRowsAsc<T extends { createdAt: number; rowId: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.createdAt - b.createdAt || a.rowId - b.rowId);
}

/** 分条回复头像只在组首显示一次（组内后续行用等宽占位保持气泡对齐）。 */
function isGroupFirst(arr: Bubble[], i: number): boolean {
  const g = arr[i].row.replyGroupId;
  if (!g) return true;
  for (let j = 0; j < i; j++) {
    if (arr[j].row.replyGroupId === g) return false;
  }
  return true;
}

function isGroupLast(arr: Bubble[], i: number): boolean {
  const g = arr[i].row.replyGroupId;
  if (!g) return true;
  for (let j = i + 1; j < arr.length; j++) {
    if (arr[j].row.replyGroupId === g) return false;
  }
  return true;
}

/** 引用块视图态：link=可点跳原消息；pending=原消息未加载、点按先加载更早；
 *  tombstone=原消息已删除（或目标缺失且无更早可加载），不可点。 */
type QuoteView =
  | { kind: "link" | "pending"; author: string; text: string }
  | { kind: "tombstone" };

interface MessageBubbleProps {
  bubble: Bubble;
  friendAvatar: string | null;
  myAvatar: string | null;
  friendName: string;
  showThinking: boolean;
  /** 整组思考（后端记在组末行 meta）：只在组首行、正文上方渲染，不夹在分条之间 */
  groupThinking: string | null;
  isGroupLast: boolean;
  isGroupFirst: boolean;
  timeShown: boolean;
  quoteView: QuoteView | null;
  onLongPress: (row: ChatMessageRow) => void;
  onRetry: (row: ChatMessageRow) => void;
  onAvatarDetail: () => void;
  onPat: () => void;
  onQuoteClick: (bubble: Bubble) => void;
  onTombstoneClick: () => void;
  onUsageClick: (row: ChatMessageRow) => void;
  showUsage: boolean;
  /** 回调闭包依赖（拍一拍后缀/busy）：变化时强制刷新，避免 memo 吞掉新闭包 */
  memoKey: string;
}

const MessageBubble = memo(function MessageBubble({
  bubble,
  friendAvatar,
  myAvatar,
  friendName,
  showThinking,
  groupThinking,
  isGroupLast,
  isGroupFirst,
  timeShown,
  quoteView,
  onLongPress,
  onRetry,
  onAvatarDetail,
  onPat,
  onQuoteClick,
  onTombstoneClick,
  onUsageClick,
  showUsage,
}: MessageBubbleProps): ReactElement {
  const { row } = bubble;
  const mine = row.role === "user";
  const [thinkOpen, setThinkOpen] = useState(false);
  // 语音气泡播放：单气泡 Audio 实例，点按播放/暂停，结束/卸载复位
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => { audioRef.current?.pause(); audioRef.current = null; }, []);
  const toggleVoice = () => {
    if (!audioRef.current) {
      const audio = new Audio(row.content);
      audio.onended = () => setPlaying(false);
      audio.onerror = () => setPlaying(false);
      audioRef.current = audio;
    }
    const audio = audioRef.current;
    if (playing) { audio.pause(); setPlaying(false); return; }
    void audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
  };
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const clearPress = () => { if (pressTimer.current) clearTimeout(pressTimer.current); pressTimer.current = null; };
  // 头像单击进详情 / 双击拍一拍：280ms 冲突守卫（窗口内第二次点按取消跳转、触发拍一拍）
  const avatarTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (avatarTimer.current) clearTimeout(avatarTimer.current);
    },
    [],
  );
  const onAvatarClick = () => {
    if (avatarTimer.current) {
      clearTimeout(avatarTimer.current);
      avatarTimer.current = null;
      onPat();
      return;
    }
    avatarTimer.current = setTimeout(() => {
      avatarTimer.current = null;
      onAvatarDetail();
    }, 280);
  };

  // 引用块内嵌气泡（Demo .bub .quoted）；表情消息无气泡底，引用块置于其上
  const quoteEl = quoteView?.kind === "tombstone" ? (
          <button
            type="button"
            className="msg-quote msg-quote--tombstone"
            data-testid={`msg-quote-${row.id}`}
            aria-disabled="true"
            aria-label="原消息已删除"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onTombstoneClick}
          >
            原消息已删除
          </button>
        ) : quoteView ? (
          <button
            type="button"
            className="msg-quote"
            data-testid={`msg-quote-${row.id}`}
            aria-label={`引用${quoteView.author}的消息，点按跳转到原消息`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onQuoteClick(bubble)}
          >
            <span className="msg-quote__author">{quoteView.author}</span>
            <span className="msg-quote__text">
              {quoteView.text.startsWith("data:") ? "[表情]" : quoteView.text}
            </span>
          </button>
        ) : null;

  return (
    <div
      className={`msg-row ${mine ? "msg-row--mine" : "msg-row--friend"}`}
      data-testid={`msg-${row.id}`}
      onPointerDown={(e) => {
        pressStart.current = { x: e.clientX, y: e.clientY };
        clearPress();
        // 定版：长按 550ms；移动超 10px（滚动）取消，不误触发
        pressTimer.current = setTimeout(() => onLongPress(row), 550);
      }}
      onPointerMove={(e) => {
        const st = pressStart.current;
        if (st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 10) clearPress();
      }}
      onPointerUp={clearPress}
      onPointerCancel={clearPress}
      onPointerLeave={clearPress}
      onContextMenu={(e) => {
        e.preventDefault();
        onLongPress(row);
      }}
    >
      {isGroupFirst ? (
      <button
        type="button"
        className="msg-avatar-btn"
        data-testid={`msg-avatar-${row.id}`}
        aria-label={mine ? "我的头像：单击打开我的，双击拍一拍自己" : "朋友头像：单击看详情，双击拍一拍"}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onAvatarClick}
      >
        {(mine ? myAvatar : friendAvatar) ? (
          <img src={(mine ? myAvatar : friendAvatar) as string} alt="" className="msg-avatar" onError={hideBrokenImg} />
        ) : (
          <MsgAvatarPlaceholder name={friendName} mine={mine} />
        )}
      </button>
      ) : (
        <span className="msg-avatar-spacer" aria-hidden="true" />
      )}
      <div className="msg-bubble-wrap">
        {row.contentType === "emoji" ? quoteEl : null}
        {isGroupFirst && groupThinking && showThinking ? (
          <div className="msg-thinking" data-testid={`thinking-${row.id}`}>
            <button
              type="button"
              className="msg-thinking__toggle"
              onClick={() => setThinkOpen((v) => !v)}
            >
              <Icon name={thinkOpen ? "chevron-down" : "chevron-right"} size={14} />
              模型思考（非朋友发言）
            </button>
            {thinkOpen ? <p className="msg-thinking__body"><span className="msg-thinking__note">以下为模型内部推理，不是朋友说的话</span>{groupThinking}</p> : null}
          </div>
        ) : null}
        {row.contentType === "emoji" ? (
          <div
            className={`msg-bubble msg-bubble--emoji ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
            data-testid={`emoji-${row.id}`}
          >
            <img src={row.content} alt="[表情]" onError={hideBrokenImg} />
          </div>
        ) : row.contentType === "voice" || bubble.attach?.kind === "voice" ? (
          <>
            {quoteEl}
            <button
              type="button"
              className={`msg-bubble msg-bubble--voice ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}${playing ? " is-playing" : ""}`}
              data-testid={`voice-${row.id}`}
              aria-label={playing ? "暂停语音" : "播放语音"}
              aria-pressed={playing}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={toggleVoice}
            >
              <span className="voice-bubble__play" aria-hidden="true">{playing ? "❚❚" : "▶"}</span>
              <span className="voice-bubble__wave" aria-hidden="true">
                {[8, 14, 20, 12, 18, 10, 16, 9].map((h, i) => (
                  <i key={`wave-${row.id}-${i}`} style={{ height: h }} />
                ))}
              </span>
              <span className="voice-bubble__duration">
                {bubble.attach?.durationSecs ? `${Math.floor(Math.max(1, Math.round(bubble.attach.durationSecs)) / 60)}:${String(Math.max(1, Math.round(bubble.attach.durationSecs)) % 60).padStart(2, "0")}` : "语音"}
              </span>
            </button>
          </>
        ) : row.contentType === "image" || bubble.attach?.kind === "image" || bubble.attach?.kind === "camera" ? (
          <>
            {quoteEl}
            <div
              className={`msg-bubble msg-bubble--image ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
              data-testid={`image-${row.id}`}
            >
              <img src={row.content} alt="[图片]" onError={hideBrokenImg} />
            </div>
          </>
        ) : bubble.attach?.kind === "file" || bubble.attach?.kind === "location" ? (
          <>
            {quoteEl}
            <div
              className={`msg-bubble msg-bubble--${bubble.attach.kind} ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
              data-testid={`${bubble.attach.kind}-${row.id}`}
            >
              <span className="msg-attach__ic" aria-hidden="true">
                {bubble.attach.kind === "file" ? <InlineIcon kind="file" size={20} /> : <InlineIcon kind="pin" size={20} />}
              </span>
              <span className="msg-attach__text">
                <span className="msg-attach__name">{bubble.attach.name ?? row.content}</span>
                <small>{bubble.attach.kind === "file"
                  ? `文件${bubble.attach.size ? ` · ${bubble.attach.size >= 1048576 ? `${(bubble.attach.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bubble.attach.size / 1024))} KB`}` : ""}`
                  : "位置"}</small>
              </span>
            </div>
          </>
        ) : (
          bubble.chunks.map((chunk, ci) => (
            <div
              className={`msg-bubble ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
              key={`${row.id}-chunk-${ci}`}
            >
              {ci === 0 ? quoteEl : null}
              {chunk.startsWith(FRIEND_CARD_PREFIX) ? (
                <span className="msg-friend-card" data-testid={`friend-card-${row.id}`}>
                  <span className="msg-attach__ic" aria-hidden="true"><Icon name="user" size={20} /></span>
                  <span className="msg-attach__text">
                    <span className="msg-attach__name">{chunk.slice(FRIEND_CARD_PREFIX.length)}</span>
                    <small>朋友名片</small>
                  </span>
                </span>
              ) : (
                renderRich(chunk)
              )}
            </div>
          ))
        )}
        <div className="msg-meta">
          {isGroupLast && !timeShown ? <span className="msg-time">{fmtTime(row.createdAt)}</span> : null}
          {row.status === "stopped" ? (
            <span className="msg-stopped" data-testid={`stopped-${row.id}`}>
              已停止
            </span>
          ) : null}
          {row.status === "failed" ? (
            <>
              <span className="msg-failed" data-testid={`chat-error-${row.id}`}>
                失败
                {row.meta ? `：${describeError(row.meta)}` : ""}
              </span>
              {!mine ? (
                <button
                  type="button"
                  className="msg-retry"
                  data-testid={`chat-retry-${row.id}`}
                  onClick={() => onRetry(row)}
                >
                  重试
                </button>
              ) : null}
            </>
          ) : null}
          {/* 1.0.13：meta 只显示本条（本轮回复组）真实消耗，缓存命中降级详情抽屉；
              无 usage 只显示时间，不估算；用量开关真控制本行（默认开） */}
          {!mine && isGroupLast && showUsage && row.status === "done" && row.usageTotal != null ? (
            <button type="button" className="msg-usage" data-testid={`msg-usage-${row.id}`}
              aria-label="查看本条用量明细" onClick={() => onUsageClick(row)}>
              本条消耗 {formatTokens(row.usageTotal)} Token ›
            </button>
          ) : null}
        </div>
        {/* UI 重做轮 M6U-B：长按菜单的点按/键盘替代入口（触控 ≥44dp） */}
        <button
          type="button"
          className="msg-more"
          aria-label="消息操作"
          data-testid={`msg-menu-${row.id}`}
          onClick={() => onLongPress(row)}
        >
          <Icon name="more-horizontal" size={16} />
        </button>
      </div>
    </div>
  );
}, (a, b) =>
  a.bubble === b.bubble &&
  a.friendAvatar === b.friendAvatar &&
  a.myAvatar === b.myAvatar &&
  a.friendName === b.friendName &&
  a.showThinking === b.showThinking &&
  a.groupThinking === b.groupThinking &&
  a.isGroupLast === b.isGroupLast &&
  a.isGroupFirst === b.isGroupFirst &&
  a.timeShown === b.timeShown &&
  a.showUsage === b.showUsage &&
  a.memoKey === b.memoKey &&
  (a.quoteView === b.quoteView ||
    (a.quoteView != null &&
      b.quoteView != null &&
      a.quoteView.kind === b.quoteView.kind &&
      (a.quoteView.kind === "tombstone" ||
        (b.quoteView.kind !== "tombstone" &&
          a.quoteView.author === b.quoteView.author &&
          a.quoteView.text === b.quoteView.text)))),
);

// ---------------------------------------------------------------------------
// 主页面
// ---------------------------------------------------------------------------

/** 失败原因的用户文案（审计⑪：不留「错误」二字裸报错）。 */
/** M5 修复轮 P1-14：从消息 meta 解析真实缓存命中量（服务商未返回 → null，不估算）。 */
function cachedOf(metaJson: string | null): number | null {
  if (!metaJson) return null;
  try {
    const v = (JSON.parse(metaJson) as { cachedTokens?: unknown }).cachedTokens;
    return typeof v === "number" ? v : null;
  } catch {
    return null;
  }
}


function describeError(metaJson: string | null): string {
  // 失败气泡优先中文友好文案（按 errorKind），英文 errorDetail 不盖住它；
  // 未知类型时仅当 detail 本身是中文才展示，否则给通用中文提示。
  const friendly: Record<string, string> = {
    timeout: "超时，请重试或检查网络",
    network: "网络中断，请重试",
    auth: "鉴权失败，请检查 API Key",
    quota: "额度不足，请检查服务商余额",
    rateLimited: "请求太频繁，请稍后再试",
    contextTooLong: "上下文太长，请压缩或清空部分记录后重试",
    address: "服务商地址有误，请到「模型服务」检查",
  };
  if (!metaJson) return "生成失败，请重试";
  try {
    const meta = JSON.parse(metaJson) as { errorKind?: string; errorDetail?: string };
    if (meta.errorKind && friendly[meta.errorKind]) return friendly[meta.errorKind];
    const detail = typeof meta.errorDetail === "string" ? meta.errorDetail.trim() : "";
    if (detail && /[\u4e00-\u9fff]/.test(detail)) return detail;
    return "生成失败，请重试";
  } catch {
    return "生成失败，请重试";
  }
}

export function ChatPage({
  friendId: friendIdProp,
}: { parentTab?: string; friendId?: string } = {}): ReactElement {
  const nav = useNav();
  const friendId =
    friendIdProp || (nav.route as { friendId?: string }).friendId || "friend-1";

  const [init, setInit] = useState<ChatInitView | null>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [streamBubbles, setStreamBubbles] = useState<string[]>([]);
  // P14（M4 审计① P1）：「分条回复节奏」消费——分条按 pace 间隔逐条呈现，最后一条实时打字。
  const [revealCount, setRevealCount] = useState(0);
  const [streamReasoning, setStreamReasoning] = useState("");
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  // M9⑫：插件 prompt: 动作 → 插入输入框（白名单文本，派发方见 PluginSlot runAction）
  useEffect(() => {
    const onPromptInsert = (ev: Event) => {
      const text = (ev as CustomEvent<{ text?: string }>).detail?.text ?? "";
      if (text) setInput((prev) => (prev ? prev + text : text));
    };
    window.addEventListener("xuyu-prompt-insert", onPromptInsert);
    return () => window.removeEventListener("xuyu-prompt-insert", onPromptInsert);
  }, []);
  const [quote, setQuote] = useState<string | null>(null);
  // M8：引用携带消息 id，引用条点击跳转原消息并高亮（持久化 draftQuote 仍只有文本，id 为会话内状态）
  const [quoteId, setQuoteId] = useState<string | null>(null);
  const [quoteRole, setQuoteRole] = useState<string | null>(null);
  // M8：拍一拍系统行（Demo 规格栏；本地展示，不入库——后端无 pat 消息类型）
  const [patLines, setPatLines] = useState<string[]>([]);
  // 作息总开关 / 休息时回复 / 拍一拍后缀：后端 schedule 为准（chat_init 下发），
  // 初值用存量 localStorage 显式值即时呈现，init 返回后以后端校准并迁移存量。
  const [scheduleOn, setScheduleOnState] = useState<boolean>(() => scheduleOnOverride(friendId) ?? true);
  const [restMode, setRestModeState] = useState<RestReplyMode>(() => restReplyOverride(friendId) ?? "normal");
  const [patSuffix, setPatSuffixState] = useState<string>(() => readPatSuffix(friendId));
  const patSuffixBaseRef = useRef(patSuffix);
  // 状态点随时间走：每分钟刷新一次「现在」，跨时段边界自动变色
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const [panel, setPanel] = useState<"none" | "emoji" | "attach">("none");
  // M8：表情面板 Tab（默认表情 / 已装表情包）
  const [emojiTab, setEmojiTab] = useState<"default" | "packs">("default");
  // M5 修复轮 P1-18：表情包按需加载标记（首次打开面板时才读取）。
  const [emojiLoaded, setEmojiLoaded] = useState(false);
  // M5 修复轮 P1-29：聊天背景 bgfile: 引用改 data URL 回读（asset 协议保持禁用）。
  const [bgCss, setBgCss] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      void chatBgCssAsync(friendId).then((css) => {
        if (alive) setBgCss(css);
      });
    };
    refresh();
    const off = onChatBgChanged(refresh);
    return () => {
      alive = false;
      off();
    };
  }, [friendId]);
  // P11 插件：提示词包 chips（生效范围明示）与表情包分组（P05 真实可用）
  const [packPrompts, setPackPrompts] = useState<Array<{ packName: string; scope: string; label: string; text: string }>>([]);
  const [packEmojis, setPackEmojis] = useState<Array<{ packName: string; items: Array<[string, string]> }>>([]);
  const [menuFor, setMenuFor] = useState<ChatMessageRow | null>(null);
  // 临时提示词芯片开关态（定版 .pack-chip-on）：选中即插入输入框、取消即移除，
  // 发送后自动清选（仅本次）；键 = packName|label|text。
  const [tempChips, setTempChips] = useState<ReadonlySet<string>>(new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false); // 上下文占用明细
  const [turnUsageFor, setTurnUsageFor] = useState<ChatMessageRow | null>(null); // 本轮用量
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [anchorClearConfirm, setAnchorClearConfirm] = useState(false);
  const [packBusyId, setPackBusyId] = useState<string | null>(null);
  const [ctxLoadError, setCtxLoadError] = useState(false);
  const [memLoadError, setMemLoadError] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [myAvatar, setMyAvatar] = useState<string | null>(null);
  const [memoryCount, setMemoryCount] = useState<number | null>(null);
  const [packList, setPackList] = useState<Array<{ id: string; name: string; scope: string; entries: number }>>([]);
  // M9④⑤⑥：记忆三层 / 上下文分层用量 / 我的提示词包（后端真数据，占位作废）
  const [ctxUsage, setCtxUsage] = useState<ContextUsageView | null>(null);
  const [memStats, setMemStats] = useState<MemoryLayerStatsView | null>(null);
  const [memEntries, setMemEntries] = useState<MemoryEntryView[]>([]);
  const [anchorInput, setAnchorInput] = useState("");
  const [anchorSaving, setAnchorSaving] = useState(false);
  const [packSaving, setPackSaving] = useState(false);
  const [dbPacks, setDbPacks] = useState<PromptPackView[]>([]);
  const [packFormOpen, setPackFormOpen] = useState(false);
  const [packForm, setPackForm] = useState({ name: "", content: "", scope: "global" });
  // M9②：拍自己的后缀（全局设置 me.pat_suffix，随备份走 settings 表）
  const [selfPatSuffix, setSelfPatSuffix] = useState("");
  // M9⑪：附件九宫格（图片/拍照/文件/位置）隐藏选择器与位置弹层
  const imagePickRef = useRef<HTMLInputElement | null>(null);
  const cameraPickRef = useRef<HTMLInputElement | null>(null);
  const filePickRef = useRef<HTMLInputElement | null>(null);
  const [locationOpen, setLocationOpen] = useState(false);
  const [locationText, setLocationText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<Array<{ messageId: string; snippet: string; createdAt: number | null }>>([]);
  const [searchState, setSearchState] = useState<"idle" | "loading" | "done">("idle");
  // 语音输入（系统识别转文字，可改再发；无识别能力时诚实提示，不伪造录音）
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceSecs, setVoiceSecs] = useState(0);
  const [voiceInterim, setVoiceInterim] = useState("");
  const voiceRef = useRef<SpeechRecognitionLike | null>(null);
  // 附件「语音」录制发送语音消息（MediaRecorder 真录音，区别于胶囊麦克风转文字）
  const [recOn, setRecOn] = useState(false);
  const [recSecs, setRecSecs] = useState(0);
  const recRef = useRef<{ recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; startedAt: number } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // 防连点：一次性动作 800ms 锁（发送/停止/重试/删除/清空/压缩/表情发送）
  const actionLockRef = useRef<Map<string, number>>(new Map());
  const lockAction = useCallback((key: string): boolean => {
    const nowMs = Date.now();
    const last = actionLockRef.current.get(key) ?? 0;
    if (nowMs - last < 800) return false;
    actionLockRef.current.set(key, nowMs);
    return true;
  }, []);
  const [toast, showToast] = useToast(2200);
  // 审计⑫：未绑模型引导跳转绑定页（非仅 toast）
  const [bindGuide, setBindGuide] = useState(false);
  // 1.0.13：与设置/后端一致默认关，init 校准前不显示（修「没开启却默认开启」）
  const [showThinkingOn, setShowThinkingOn] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const [compressResult, setCompressResult] = useState<CompressResult | null>(null);
  const [prefs, setPrefs] = useState<ChatPrefs>(DEFAULT_CHAT_PREFS);
  // 事件订阅闭包需要最新偏好/会话信息（effect 只按 friendId 订阅）。
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const initRef = useRef(init);
  initRef.current = init;
  const [nearBottom, setNearBottom] = useState(true);
  const nearBottomRef = useRef(true);
  // 1.0.3 滚动锚定：pinned=贴底跟随（新消息/流式/键盘弹起自动滚底）；
  // 用户手动上滑离底 >120px 解除，点回到底部/自己发送重新贴底。
  const pinnedRef = useRef(true);
  const programmaticScrollUntilRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // M5 修复轮 P1-34：load 代次 / 流片去重 / 乐观气泡 id（竞态治理）。
  const loadSeqRef = useRef(0);
  const seenChunksRef = useRef<Set<string>>(new Set());
  const optimisticIdRef = useRef<string | null>(null);
  const streamBubblesRef = useRef<string[]>([]);
  useEffect(() => {
    streamBubblesRef.current = streamBubbles;
  }, [streamBubbles]);
  const restoredRef = useRef(false);

  // 审计⑧（M3）：切换会话时重置草稿恢复标志，防串会话。
  useEffect(() => {
    restoredRef.current = false;
    setPatLines([]);
    setQuoteId(null);
    setQuoteRole(null);
    setEmojiTab("default");
    setPanel("none");
    setMenuFor(null); setSettingsOpen(false); setTempChips(new Set());
    setUsageOpen(false); setTurnUsageFor(null); setMemoryOpen(false);
    setPacksOpen(false); setSearchOpen(false); setClearConfirm(false);
    if (voiceRef.current) { try { voiceRef.current.abort(); } catch { /* 已停 */ } voiceRef.current = null; }
    setVoiceOn(false); setVoiceInterim("");
    if (recRef.current) {
      try { recRef.current.recorder.stop(); } catch { /* 已停 */ }
      recRef.current.stream.getTracks().forEach((tr) => tr.stop());
      recRef.current = null;
    }
    setRecOn(false); setRecSecs(0);
    // 切朋友重读即时值（后端校准在 load 的 init 返回后）
    setScheduleOnState(scheduleOnOverride(friendId) ?? true);
    setRestModeState(restReplyOverride(friendId) ?? "normal");
    setPatSuffixState(readPatSuffix(friendId));
    setNow(new Date());
  }, [friendId]);

  // M9②：作息三件套真入库（schedule JSON 随 friend_save 落库、进备份；
  // localStorage presence 同步写仅作状态点即时呈现，不再是唯一存储）。
  const persistSchedule = useCallback(
    async (patch: { enabled?: boolean; restReply?: string; patSuffix?: string }) => {
      try {
        const view = await api.friendGet(friendId);
        if (!view) return false;
        const s = view.full.schedule;
        await api.friendSave({
          id: friendId,
          name: view.full.name,
          remark: view.full.remark,
          avatar: view.full.avatarPath,
          cover: view.full.coverPath,
          signature: view.full.signature,
          gender: view.full.gender,
          age: view.full.age,
          birthday: view.full.birthday,
          region: view.full.region,
          tags: view.full.tags,
          groupName: view.full.groupName,
          persona: view.full.persona,
          schedule: {
            start: s.start,
            end: s.end,
            enabled: patch.enabled ?? s.enabled ?? true,
            restReply: patch.restReply ?? s.restReply ?? "normal",
            patSuffix: patch.patSuffix ?? s.patSuffix ?? "",
          },
        });
        return true;
      } catch {
        showToast("作息设置保存失败，已还原");
        return false;
      }
    },
    [friendId, showToast],
  );

  // M9⑥：我的提示词包（prompt_packs 表）——列表/启停/排序/删除走后端。
  const reloadDbPacks = useCallback(() => {
    void m9Api.promptPackList().then(setDbPacks).catch(() => undefined);
  }, []);
  useEffect(() => { reloadDbPacks(); }, [reloadDbPacks]);

  // M9⑤：上下文分层用量——打开占用明细时取真实数据（四项相加=总量）。
  useEffect(() => {
    if (!usageOpen) return;
    setCtxLoadError(false);
    void m9Api.contextUsage(friendId).then(setCtxUsage).catch(() => { setCtxUsage(null); setCtxLoadError(true); });
  }, [usageOpen, friendId]);

  // M9④：记忆三层——打开记忆抽屉时取条数/条目/本轮注入量。
  const reloadMemory = useCallback(() => {
    void Promise.all([m9Api.memoryStats(friendId), m9Api.memoryEntries(friendId)])
      .then(([st, es]) => { setMemStats(st); setMemEntries(es); setMemLoadError(false); })
      .catch(() => setMemLoadError(true));
  }, [friendId]);
  useEffect(() => { if (memoryOpen) reloadMemory(); }, [memoryOpen, reloadMemory]);

  // M9②：拍自己后缀（全局设置）。
  useEffect(() => {
    void api.settingGet("me.pat_suffix").then((v) => setSelfPatSuffix(v ?? "")).catch(() => undefined);
  }, []);

  // M9⑪：附件发送（图片/拍照走前端压缩后上行；文件/位置走后端 meta.attach 标记）。
  // load 在下方定义，回调体延迟执行安全；依赖不列 load（列出即触发 TDZ）。
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load 在下方定义，列入依赖触发 TDZ；回调延迟执行读最新 load
  const sendAttachment = useCallback(
    async (kind: "image" | "camera" | "file" | "location" | "voice", data: string, name?: string) => {
      if (!lockAction(`attach-${kind}`)) return false;
      try {
        await m9Api.sendAttachment(friendId, kind, data, name);
        showToast(kind === "location" ? "位置已发送" : kind === "voice" ? "语音已发送" : "附件已发送");
        await load();
        requestAnimationFrame(() => scrollToBottom(true));
        return true;
      } catch (e) {
        showToast(String(e));
        return false;
      }
    },
    [friendId, showToast],
  );

  // 审计⑨：从消息页搜索命中定位到消息——滚动到该气泡并短暂高亮。
  const anchorRef = useRef<string | null | undefined>(undefined);
  if (anchorRef.current === undefined) anchorRef.current = takeChatAnchor() ?? null;
  useEffect(() => {
    const id = anchorRef.current;
    if (!id) return;
    const el = document.querySelector(`[data-testid="msg-${id}"]`) as HTMLElement | null;
    if (!el) return; // 消息尚未加载，等 bubbles 就绪后重试
    anchorRef.current = null;
    if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
    el.classList.add("msg-anchored");
    setTimeout(() => el.classList.remove("msg-anchored"), 1700);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅 bubbles.length 变化时重试定位锚点，jump 逻辑读 DOM
  }, [bubbles.length]);

  /** 滚动定位到某条已渲染消息并高亮闪烁（.msg-anchored，约 1.6s），焦点同步落过去。 */
  const jumpToMessage = useCallback((id: string): boolean => {
    const el = document.querySelector(`[data-testid="msg-${id}"]`) as HTMLElement | null;
    if (!el) return false;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
    el.classList.add("msg-anchored");
    setTimeout(() => el.classList.remove("msg-anchored"), 1700);
    el.tabIndex = -1;
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    return true;
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    pinnedRef.current = true;
    nearBottomRef.current = true;
    setNearBottom(true);
    if (!el) return;
    // 双 rAF：等新气泡真正进 DOM、布局完成后再量 scrollHeight
    // （旧实现发送时同步滚，量的是旧高度，列表往上走不锚底）。
    programmaticScrollUntilRef.current = Date.now() + 600;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const node = scrollRef.current;
        if (!node) return;
        if (typeof node.scrollTo === "function") {
          node.scrollTo({ top: node.scrollHeight, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" });
        } else {
          node.scrollTop = node.scrollHeight;
        }
      });
    });
  }, []);

  const load = useCallback(async () => {
    // M5 修复轮 P1-34：load 代次校验——切会话后旧请求返回不得覆盖新会话（串话）；
    // busy 以后端 generating 为权威（丢 finished 事件不卡死）；切换即清待发草稿定时器。
    const seq = ++loadSeqRef.current;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    const view = await chatApi.init(friendId);
    setLoadError(false);
    if (seq !== loadSeqRef.current) return;
    setInit(view);
    setShowThinkingOn(view.showThinking);
    // 作息以后端为准；存量 localStorage 显式值与后端不一致时以存量为准并回写
    // 后端迁移（旧版编辑页只写 localStorage），之后双源收敛、镜像同步。
    {
      const legacyOn = scheduleOnOverride(friendId);
      const legacyRest = restReplyOverride(friendId);
      const backendRest = normalizeRestReply(view.restReply);
      const on = legacyOn ?? view.scheduleEnabled ?? true;
      const rest = legacyRest ?? backendRest;
      setScheduleOnState(on);
      setRestModeState(rest);
      setScheduleOn(friendId, on);
      setRestReplyMode(friendId, rest);
      if (view.patSuffix) setPatSuffixState(view.patSuffix);
      if (on !== (view.scheduleEnabled ?? true) || rest !== backendRest) {
        void persistSchedule({ enabled: on, restReply: rest });
      }
    }
    const rows = await chatApi.messages(friendId, 100);
    if (seq !== loadSeqRef.current) return;
    setBubbles(sortRowsAsc(rows).map(toBubble));
    setHasMore(rows.length >= 100);
    setBusy(view.generating);
    // 草稿恢复（审计⑧：切页/杀进程后回来仍保留；发送成功后端清空）。
    if (!restoredRef.current) {
      restoredRef.current = true;
      try {
        const list = await socialApi.conversationList();
        const mine = list.find((c) => c.friendId === friendId);
        if (mine?.draft) setInput(mine.draft);
        if (mine?.draftQuote) setQuote(mine.draftQuote);
      } catch {
        // 草稿读取失败不影响聊天
      }
    }
    // 进入会话即清零未读（P01）。
    void socialApi.conversationMarkRead(friendId).catch(() => undefined);
    // 未绑定模型（审计①）：发送禁用，但页面正常浏览。
  }, [friendId, persistSchedule]);

  const firstLoadRef = useRef(true);
  useEffect(() => { firstLoadRef.current = true; }, [friendId]);
  useEffect(() => {
    void load()
      .then(() => {
        // 定版：进页滚到最新（有搜索锚点时让锚点定位优先）
        if (firstLoadRef.current && !anchorRef.current) {
          firstLoadRef.current = false;
          requestAnimationFrame(() => scrollToBottom(false));
        }
      })
      .catch(() => { setLoadError(true); showToast("加载失败，请重试"); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- friendId 变化时加载会话，load 闭包已捕获当次 friendId
  }, [load, showToast]);
  useEffect(() => {
    let alive = true;
    void socialApi.meProfileGet?.().then((me) => { if (alive) setMyAvatar(me?.avatar ?? null); }).catch(() => undefined);
    void socialApi.relationStats?.(friendId).then((st) => { if (alive) setMemoryCount(st?.memoryCount ?? null); }).catch(() => undefined);
    return () => { alive = false; };
  }, [friendId]);
  // Esc 关输入面板（抽屉由 Sheet 自带 Esc）；离开页面停语音
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPanel("none"); };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (voiceRef.current) { try { voiceRef.current.abort(); } catch { /* 已停 */ } voiceRef.current = null; }
    };
  }, []);
  // 输入框自适应高（胶囊总高 56 = padding 4+4 + 边框 2 + textarea min 46；max 110 内滚）
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(110, Math.max(46, el.scrollHeight))}px`;
  }, [input]);

  // P14（M4 审计① P1）：读取聊天偏好，回车/分条/语速/通知全部真实消费。
  useEffect(() => {
    void (async () => {
      try {
        const g = async (key: string, def: string) => (await api.settingGet(key).catch(() => null)) ?? def;
        const [enterSend, splitPace, ttsRate, ttsVoice, notifyEnabled, notifySound, soundChoice, vibrate, quietStart, quietEnd] =
          await Promise.all([
            g(SETTING_KEYS.enterSend, "1"),
            g(SETTING_KEYS.splitPace, "normal"),
            g(SETTING_KEYS.ttsRate, "1"),
            g("tts.voice", "default"),
            g(SETTING_KEYS.notifyEnabled, "1"),
            g(SETTING_KEYS.notifySound, "0"),
            g("notify.sound_choice", "dingdong"),
            g("notify.vibrate", "1"),
            g(SETTING_KEYS.notifyQuietStart, "23:00"),
            g(SETTING_KEYS.notifyQuietEnd, "08:00"),
          ]);
        setPrefs({
          enterSend: enterSend === "1" || enterSend === "true",
          splitPace: splitPace === "fast" || splitPace === "slow" ? splitPace : "normal",
          ttsRate: Number(ttsRate) || 1,
          ttsVoice: normalizeTtsVoice(ttsVoice),
          notifyEnabled: notifyEnabled === "1" || notifyEnabled === "true",
          // 旧版音色「无声」残值兜底判关（归一音色后不误播）；总开关开启时设置页清残值
          notifySound: (notifySound === "1" || notifySound === "true") && soundChoice !== "silent",
          soundChoice: normalizeSoundChoice(soundChoice),
          vibrate: vibrate === "1" || vibrate === "true",
          quietStart,
          quietEnd,
        });
      } catch {
        // 读取失败用默认偏好
      }
    })();
  }, []);

  // P11：已装提示词包（全局 / 仅当前朋友，防人设串联）与表情包（P05 面板）。
  useEffect(() => {
    void (async () => {
      try {
        const packs = await pluginApi.list();
        const prompts: typeof packPrompts = [];
        for (const p of packs.filter((x) => x.kind === "prompt" && x.enabled)) {
          const scopeOk = p.scope === "global" || p.scope === `friend:${friendId}`;
          if (!scopeOk) continue;
          const entries = await pluginApi.promptEntries(p.id).catch(() => [] as Array<[string, string]>);
          for (const [label, text] of entries) {
            prompts.push({ packName: p.name, scope: p.scope, label, text });
          }
        }
        setPackPrompts(prompts);
        setPackList(packs.filter((x) => x.kind === "prompt" && x.enabled && (x.scope === "global" || x.scope === `friend:${friendId}`))
          .map((x) => ({ id: x.id, name: x.name, scope: x.scope, entries: prompts.filter((e) => e.packName === x.name).length })));
      } catch {
        // 插件读取失败不阻塞聊天
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载/切朋友时预载插件条目，闭包读当次 friendId
  }, [friendId]);

  // M5 修复轮 P1-18：表情包 base64 按需加载——打开表情面板时才读取
  // （旧进聊天页即预载全部表情 data URL，拖慢聊天打开）。
  useEffect(() => {
    if (panel !== "emoji" || emojiLoaded) return;
    void (async () => {
      try {
        const packs = await pluginApi.list();
        const emojis: typeof packEmojis = [];
        for (const p of packs.filter((x) => x.kind === "emoji" && x.enabled)) {
          const items = await pluginApi.emojiImages(p.id).catch(() => [] as Array<[string, string]>);
          if (items.length) emojis.push({ packName: p.name, items });
        }
        setPackEmojis(emojis);
      } catch {
        // 插件读取失败不阻塞聊天
      } finally {
        setEmojiLoaded(true);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载/切朋友时预载表情包，闭包读当次 friendId
  }, [panel, emojiLoaded]);

  // ---- 流式事件（分条打字节奏：index/total 逐条呈现） ----
  useEffect(() => {
    // M5 修复轮 P1-34：切会话重置流状态/去重集，防上一会话残留串话。
    setStreamBubbles([]);
    setStreamReasoning("");
    setRevealCount(0);
    seenChunksRef.current = new Set();
    const un1 = onChatEvent<ChatStreamEvent>("chat://stream", (e) => {
      if (e.friendId !== friendId) return;
      // M5 修复轮 P1-34：同片重复投递（重复订阅/事件重发）去重——幻影重复文本。
      if (e.chunkId) {
        if (seenChunksRef.current.has(e.chunkId)) return;
        seenChunksRef.current.add(e.chunkId);
      }
      if (e.reasoning) {
        // 思考流总量上限：只保留尾部 4000 字（展示只取尾部），防超长思考撑爆内存/渲染。
        const chunk = e.reasoning.slice(-4000);
        setStreamReasoning((prev) => (prev + chunk).slice(-4000));
        return;
      }
      setStreamBubbles((prev) => {
        const next = [...prev];
        while (next.length <= (e.replace ? e.index : 0)) next.push("");
        const target = e.replace ? e.index : 0;
        next[target] = e.replace ? e.content : (next[target] ?? "") + e.content;
        return next;
      });
    });
    const un2 = onChatEvent<ChatFinishedEvent>("chat://finished", (e) => {
      if (e.friendId !== friendId) return;
      setBusy(false);
      // M5 修复轮 P1-34：停止保留部分输出并落占位行（旧 reload 把停止瞬间的流式
      // 输出冲掉、且无任何「已停止」标识）。
      if (e.status === "stopped") {
        const kept = streamBubblesRef.current.filter((p) => p);
        setStreamBubbles([]);
        setStreamReasoning("");
        const stamp = Date.now();
        setBubbles((prev) => [
          ...prev,
          ...kept.map((content, i) =>
            toBubble({
              id: `stopped-${stamp}-${i}`,
              friendId,
              conversationId: "",
              role: "assistant",
              content,
              contentType: "text",
              status: "done",
              replyGroupId: null,
              usageInput: null,
              usageOutput: null,
              usageTotal: null,
              usageSource: null,
              model: null,
              meta: null,
              createdAt: stamp,
              rowId: 0,
            }),
          ),
          toBubble({
            id: `stopped-${stamp}`,
            friendId,
            conversationId: "",
            role: "assistant",
            content: "（已停止生成）",
            contentType: "text",
            status: "done",
            replyGroupId: null,
            usageInput: null,
            usageOutput: null,
            usageTotal: null,
            usageSource: null,
            model: null,
            meta: JSON.stringify({ stopped: true }),
            createdAt: stamp,
              rowId: 0,
          }),
        ]);
        scrollToBottom(true);
        return;
      }
      setStreamBubbles([]);
      setStreamReasoning("");
      // P14（M4 审计① P1）：提示音与系统通知真实消费（开关/免打扰/权限共同决定行为）。
      const p = prefsRef.current;
      if (e.status === "done" && !inQuietHours(new Date(), p.quietStart, p.quietEnd)) {
        const last = [...e.rows].reverse().find((r) => r.role === "assistant");
        const preview = (last?.content ?? "回复完成").slice(0, 40);
        // 1.0.14 三开关正交、各管一段：提示音总开关（默认关）管页内播放与系统通知声音，
        // 振动开关（默认开）管振动，新消息提示（默认开）只管系统通知栏推送。
        // 免打扰时段内整块不触发（上层已判）。
        if (p.notifySound) void playChoiceSound(p.soundChoice);
        vibrateIfEnabled(p.vibrate);
        if (p.notifyEnabled) {
          void appApi
            .notifyPost(
              `${displayName({
                name: initRef.current?.name,
                remark: (initRef.current as { remark?: string | null } | null)?.remark ?? null,
              })} 回复了你`,
              preview,
              // 系统通知声音/振动与页内提示同口径（Kotlin 四渠道选一）
              { sound: p.notifySound, vibrate: p.vibrate },
            )
            .catch(() => undefined);
        }
      }
      // 审计⑥（M3）：finished 不强制拉回——仅用户近底时才滚到底。
      void load()
        .then(() => {
          if (nearBottomRef.current) scrollToBottom(true);
        })
        .catch(() => undefined);
    });
    return () => {
      void un1.then((u) => u());
      void un2.then((u) => u());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按 friendId 订阅事件，闭包经 ref 读最新偏好/会话
  }, [friendId]);

  // ---- 草稿持久化（审计⑧：500ms 防抖） ----
  const persistDraft = useCallback(
    (text: string, quoteText: string | null) => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        void socialApi
          .conversationSetDraft(friendId, text.trim() ? text : null, quoteText)
          .catch(() => undefined);
      }, 500);
    },
    [friendId],
  );

  const capWarnedRef = useRef(false);
  const setInputPersist = (text: string) => {
    let next = text;
    if (next.length > MAX_MESSAGE_CHARS) {
      next = next.slice(0, MAX_MESSAGE_CHARS);
      if (!capWarnedRef.current) { capWarnedRef.current = true; showToast(`单条消息最多 ${MAX_MESSAGE_CHARS} 字，已截断`); }
    } else if (next.length < MAX_MESSAGE_CHARS) capWarnedRef.current = false;
    setInput(next);
    persistDraft(next, quote);
  };

  // ---- 滚动（审计⑨：只在近底时自动滚动） ----
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 100;
    setNearBottom(near);
    nearBottomRef.current = near;
    // 程序滚动（平滑动画途中 distance 暂大）不解除贴底；用户手动上滑才解除
    if (Date.now() > programmaticScrollUntilRef.current) {
      pinnedRef.current = distance < 120;
    }
  };

  // 贴底跟随：新消息落库/流式增量/思考行变化时滚底；用户上滑看历史不拉回
  useEffect(() => {
    if (pinnedRef.current) scrollToBottom(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 贴底跟随只看消息/流式变化，scrollToBottom 为稳定回调
  }, [bubbles.length, streamBubbles, streamReasoning, busy]);

  // 键盘弹起/收起（visualViewport 变化）时贴底保持最新消息可见
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => { if (pinnedRef.current) scrollToBottom(false); };
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 键盘监听只挂一次，回调经 ref 读贴底状态
  }, []);

  // P14（M4 审计① P1）：「分条回复节奏」消费——按 pace 间隔逐条呈现分条。
  useEffect(() => {
    if (streamBubbles.length === 0) {
      setRevealCount(0);
      return;
    }
    if (revealCount >= streamBubbles.length) return;
    const timer = setTimeout(
      () => setRevealCount((c) => Math.min(c + 1, streamBubbles.length)),
      splitRevealDelay(prefs.splitPace),
    );
    return () => clearTimeout(timer);
  }, [streamBubbles.length, revealCount, prefs.splitPace]);

  // ---- 发送（审计①：未绑模型三处守卫） ----
  const guardBound = (): boolean => {
    if (init && !init.bound) {
      // 审计⑫：非仅 toast，弹引导并可直达绑定页（P06 朋友详情）
      setBindGuide(true);
      return false;
    }
    return true;
  };

  /** 休息中发送语义（作息开关/子设置读后端校准后的状态）：
   *  offline = 前端拦截不发送并提示；sleepy/normal = 照常发送（sleepy 仅多一条提示）。
   *  返回 true 表示已拦截。 */
  const restSendBlocked = (): boolean => {
    if (!init) return false;
    const restingNow = isRestingEnabled(scheduleOn, { wakeStart: init.wakeStart, wakeEnd: init.wakeEnd });
    if (!restingNow) return false;
    const mode = restMode;
    if (mode === "offline") {
      showToast("对方休息中，消息未发送，等在线后再发");
      return true;
    }
    if (mode === "sleepy") showToast("对方休息中，已发送（困倦简短）");
    return false;
  };

  /** 表情包发送（内置包 + 插件包共用）：走现有 message_send_emoji，
   *  落库 contentType="emoji"，不经文本发送链路、不占 Token。 */
  const sendEmojiMessage = async (getDataUrl: () => Promise<string>) => {
    if (busy) { showToast("正在生成，先停止再发表情包"); return; }
    if (!lockAction("send-emoji")) return;
    if (restSendBlocked()) return;
    try {
      const dataUrl = await getDataUrl();
      await pluginApi.sendEmoji(friendId, dataUrl);
      await load();
      scrollToBottom(true);
    } catch (e) { showToast(String(e)); }
  };

  /** 真发一条文本（输入框发送 / 朋友名片 / 自己消息重发共用同一链路）。
   *  clearInput=false 时不动草稿与引用（名片/重发不吞正在打的字）。 */
  const sendText = async (rawText: string, clearInput: boolean) => {
    const text = rawText.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!text || busy) return;
    if (!guardBound()) return;
    if (restSendBlocked()) return; // 输入保留，不清空草稿；被拦截不占防连点锁
    if (!lockAction("send")) return;
    const quoteText = clearInput ? quote : null;
    const quoteTargetId = clearInput ? quoteId : null;
    const quoteTargetRole = clearInput ? quoteRole : null;
    setBusy(true);
    if (clearInput) {
      setInput("");
      setTempChips(new Set()); // 临时芯片仅本次：发出即清选
    }
    if (clearInput) {
      setQuote(null);
      setQuoteId(null);
      setQuoteRole(null);
    }
    setPanel("none");
    // 审计⑤（M3）：发送时取消待发防抖定时器，防旧草稿把输入框「复活」。
    if (clearInput && draftTimer.current) clearTimeout(draftTimer.current);
    // 乐观插入用户气泡（P1-34：记录 id，失败回滚防幻影）
    const optimisticId = `local-${Date.now()}`;
    optimisticIdRef.current = optimisticId;
    setBubbles((prev) => [
      ...prev,
      toBubble({
        id: optimisticId,
        friendId,
        conversationId: "",
        role: "user",
        // 与落库形态一致：正文纯文本，引用走 meta.quote（气泡内引用块渲染）
        content: text,
        contentType: "text",
        status: "done",
        replyGroupId: null,
        usageInput: null,
        usageOutput: null,
        usageTotal: null,
        usageSource: null,
        model: null,
        meta: quoteText
          ? JSON.stringify({ quote: quoteText, quoteId: quoteTargetId, quoteRole: quoteTargetRole })
          : null,
        createdAt: Date.now(),
        rowId: 0,
      }),
    ]);
    scrollToBottom(true);
    try {
      // M9③：引用原消息 id/作者随发送传后端，落 meta.quoteId/quoteRole，
      // 跳转精确匹配、原消息删除后后端补 quoteDeleted 标记。
      await chatApi.send(friendId, text, quoteText ?? undefined, quoteTargetId, quoteTargetRole);
      if (clearInput) void socialApi.conversationSetDraft(friendId, null, null).catch(() => undefined);
    } catch (e) {
      // M5 修复轮 P1-34：失败回滚乐观气泡（旧：留幻影用户气泡）。
      const oid = optimisticIdRef.current;
      optimisticIdRef.current = null;
      if (oid) setBubbles((prev) => prev.filter((b) => b.row.id !== oid));
      // 失败恢复草稿与引用（审计⑧；名片/重发不动草稿）
      setBusy(false);
      if (clearInput) {
        setInput(text);
        setQuote(quoteText);
        setQuoteId(quoteTargetId);
        setQuoteRole(quoteTargetRole);
        persistDraft(text, quoteText);
      }
      showToast(String(e));
    }
  };

  const send = () => sendText(input, true);

  const retry = async (row: ChatMessageRow) => {
    // M5 修复轮 P0-4：生成中禁止重试（后端另有原子占位守卫，双守卫）。
    if (busy) return;
    if (!guardBound()) return;
    if (!row.replyGroupId) return;
    if (!lockAction(`retry-${row.replyGroupId}`)) return;
    setBusy(true);
    try {
      await chatApi.retry(friendId, row.replyGroupId);
    } catch (e) {
      setBusy(false);
      showToast(String(e));
    }
  };

  // 停止生成（审计⑪：停止后保留部分输出）
  const stopGen = async () => {
    if (stopping || !lockAction("stop")) return;
    setStopping(true);
    try {
      await chatApi.stop(friendId);
    } catch (e) {
      showToast(String(e));
    } finally {
      setStopping(false);
    }
  };

  const compressNow = async () => {
    if (!guardBound()) return;
    if (compressing || !lockAction("compress")) return; // 防连点（审计⑩）
    setCompressing(true);
    try {
      const result = await chatApi.compress(friendId);
      setCompressResult(result);
      showToast("立即压缩已完成，已同步记忆文件");
      const view = await chatApi.init(friendId);
      setInit(view);
    } catch (e) {
      showToast(String(e));
    } finally {
      setCompressing(false);
    }
  };

  const loadingOlderRef = useRef(false);
  /** 加载更早一页，返回新加载的行（引用跳转重试定位用）；失败/无更早返回 []。 */
  const loadOlder = async (from?: ChatMessageRow[]): Promise<ChatMessageRow[]> => {
    const first = from ? from[0] : bubbles[0]?.row;
    if (!first || loadingOlderRef.current) return [];
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    const scroller = scrollRef.current;
    const prevHeight = scroller?.scrollHeight ?? 0;
    const prevTop = scroller?.scrollTop ?? 0;
    try {
      // M5 修复轮 P1-34：复合游标翻页——旧 createdAt-1 同毫秒消息被跳过。
      const rows = await chatApi.messages(friendId, 50, first.createdAt, first.rowId);
      if (rows.length === 0) {
        setHasMore(false);
        return [];
      }
      setHasMore(rows.length >= 50);
      setBubbles((prev) => [...sortRowsAsc(rows).map(toBubble), ...prev]);
      // 定版：手动加载保持阅读位置不跳动
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
      });
      return sortRowsAsc(rows);
    } catch {
      showToast("加载更早消息失败，请重试");
      return [];
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  };

  /** 在给定气泡列表里找引用原消息：优先 id；后端 meta 无 id 时按文本匹配
   *  （引用文本是原内容前 60 字，故 startsWith；取引用者之前最近一条同文）。 */
  const findQuoteTarget = (
    list: Bubble[],
    selfId: string | null,
    quoteText: string,
    quoteTargetId: string | null,
  ): ChatMessageRow | null => {
    if (quoteTargetId) {
      const byId = list.find((b) => b.row.id === quoteTargetId);
      if (byId) return byId.row;
    }
    const selfIdx = selfId ? list.findIndex((b) => b.row.id === selfId) : list.length;
    const end = selfIdx >= 0 ? selfIdx : list.length;
    for (let i = end - 1; i >= 0; i--) {
      const row = list[i].row;
      if (row.id !== selfId && row.content.startsWith(quoteText)) return row;
    }
    return null;
  };

  /** 引用点击（气泡内引用块 / 输入区引用条共用）：已加载直接跳；
   *  未加载先加载更早一页重试一次；仍找不到提示。 */
  const jumpToQuote = async (
    selfId: string | null,
    quoteText: string,
    quoteTargetId: string | null,
  ): Promise<void> => {
    let list = bubbles;
    let target = findQuoteTarget(list, selfId, quoteText, quoteTargetId);
    // 定版：原消息在更早历史时逐页加载再定位（上限 20 页防死循环）
    for (let page = 0; !target && page < 20; page++) {
      const older = await loadOlder(list.map((b) => b.row));
      if (older.length === 0) break;
      list = [...older.map(toBubble), ...list];
      target = findQuoteTarget(list, selfId, quoteText, quoteTargetId);
    }
    if (!target) { showToast("原消息不在已加载范围内"); return; }
    const id = target.id;
    setTimeout(() => { if (!jumpToMessage(id)) showToast("原消息不在已加载范围内"); }, 60);
  };

  /** 按 id 定位（查找聊天记录结果）：逐页加载更早直到命中。 */
  const jumpToId = async (id: string): Promise<void> => {
    if (jumpToMessage(id)) return;
    let list = bubbles;
    for (let page = 0; page < 20; page++) {
      const older = await loadOlder(list.map((b) => b.row));
      if (older.length === 0) break;
      list = [...older.map(toBubble), ...list];
      if (list.some((b) => b.row.id === id)) {
        setTimeout(() => jumpToMessage(id), 60);
        return;
      }
    }
    showToast("原消息不在已加载范围内");
  };

  // ---- 语音输入：系统识别转文字进输入框，可改再发（不消耗 Token）----
  const stopVoice = useCallback((keep: boolean) => {
    const rec = voiceRef.current;
    voiceRef.current = null;
    setVoiceOn(false);
    setVoiceInterim("");
    if (rec) { try { if (keep) rec.stop(); else rec.abort(); } catch { /* 已停 */ } }
  }, []);
  const startVoice = () => {
    if (!init?.bound) { setBindGuide(true); return; }
    const Ctor = speechRecognitionCtor();
    if (!Ctor) { showToast("当前设备不支持语音识别，可打字发送"); return; }
    setPanel("none");
    const rec = new Ctor();
    rec.lang = "zh-CN"; rec.interimResults = true; rec.continuous = true;
    rec.onresult = (e) => {
      let finalText = ""; let interim = "";
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0]?.transcript ?? ""; else interim += r[0]?.transcript ?? "";
      }
      setVoiceInterim(interim);
      if (finalText) setInputPersist((inputRef.current?.value ?? input) + finalText);
    };
    rec.onerror = () => { stopVoice(false); showToast("语音识别失败，可打字发送"); };
    rec.onend = () => { if (voiceRef.current === rec) { voiceRef.current = null; setVoiceOn(false); setVoiceInterim(""); } };
    voiceRef.current = rec;
    setVoiceSecs(0); setVoiceInterim(""); setVoiceOn(true);
    try { rec.start(); } catch { stopVoice(false); showToast("语音识别启动失败，可打字发送"); }
  };
  useEffect(() => {
    if (!voiceOn) return;
    const t = setInterval(() => setVoiceSecs((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [voiceOn]);
  const voiceClock = `${Math.floor(voiceSecs / 60)}:${String(voiceSecs % 60).padStart(2, "0")}`;

  // ---- 附件语音：真录音发送语音消息（后端 kind=voice，name=时长秒数）----
  const stopRecord = useCallback((send: boolean) => {
    const rec = recRef.current;
    recRef.current = null;
    setRecOn(false);
    if (!rec) return;
    const durationSecs = Math.max(1, Math.round((Date.now() - rec.startedAt) / 1000));
    rec.recorder.onstop = () => {
      rec.stream.getTracks().forEach((tr) => tr.stop());
      if (!send) { showToast("已取消语音"); return; }
      const blob = new Blob(rec.chunks, { type: rec.recorder.mimeType || "audio/webm" });
      if (blob.size === 0) { showToast("没录到声音，再试一次"); return; }
      const reader = new FileReader();
      reader.onload = () => void sendAttachment("voice", String(reader.result), String(durationSecs));
      reader.onerror = () => showToast("语音读取失败，请重试");
      reader.readAsDataURL(blob);
    };
    try { rec.recorder.stop(); } catch { rec.stream.getTracks().forEach((tr) => tr.stop()); }
  }, [sendAttachment, showToast]);
  const startRecord = async () => {
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      showToast("当前设备不支持录音，可打字发送");
      return;
    }
    if (voiceOn) stopVoice(false);
    setPanel("none");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]
        .find((m) => MediaRecorder.isTypeSupported?.(m));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      recRef.current = { recorder, stream, chunks, startedAt: Date.now() };
      setRecSecs(0);
      setRecOn(true);
      recorder.start();
    } catch {
      showToast("麦克风权限被拒绝，无法录音；可到系统设置开启后重试");
    }
  };
  useEffect(() => {
    if (!recOn) return;
    const timer = setInterval(() => setRecSecs((v) => {
      if (v + 1 >= 60) { stopRecord(true); return 60; } // 单条语音上限 60 秒，到时自动发送
      return v + 1;
    }), 1000);
    return () => clearInterval(timer);
  }, [recOn, stopRecord]);
  const recClock = `${Math.floor(recSecs / 60)}:${String(recSecs % 60).padStart(2, "0")}`;

  // ---- 聊天设置动作：重新生成 / 清空 / 查找（只搜当前朋友）----
  const regenerateLast = () => {
    const last = [...bubbles].reverse().find((b) => b.row.role === "assistant" && b.row.replyGroupId);
    if (!last) { showToast("还没有可重新生成的回复"); return; }
    if (busy) { showToast("正在生成，先停止再重新生成"); return; }
    setSettingsOpen(false);
    void retry(last.row);
  };
  const clearChat = async () => {
    if (clearing || !lockAction("clear-chat")) return;
    if (busy) { showToast("正在生成，先停止再清空"); return; }
    setClearing(true);
    try {
      await socialApi.conversationClear(friendId);
      setBubbles([]); setHasMore(false); setPatLines([]);
      setQuote(null); setQuoteId(null); setQuoteRole(null);
      setClearConfirm(false); setSettingsOpen(false);
      showToast("聊天记录已清空，朋友与记忆保留");
      void load().catch(() => undefined);
    } catch (e) { showToast(String(e)); } finally { setClearing(false); }
  };
  const searchSeqRef = useRef(0);
  const runSearch = useCallback(async (raw?: string) => {
    const q = (raw ?? searchQuery).trim();
    const seq = ++searchSeqRef.current;
    if (!q) { setSearchHits([]); setSearchState("idle"); return; }
    setSearchState("loading");
    try {
      const hits = await socialApi.searchAll(q);
      if (seq !== searchSeqRef.current) return; // 实时过滤竞态：旧结果不覆盖新输入
      setSearchHits(hits.messages.filter((h) => h.friendId === friendId && h.messageId)
        .map((h) => ({ messageId: h.messageId as string, snippet: h.snippet, createdAt: h.createdAt })));
    } catch {
      if (seq !== searchSeqRef.current) return;
      // 后端搜索不可用时退回已加载消息内查找（诚实标注范围）
      setSearchHits(bubbles.filter((b) => b.row.content.includes(q))
        .map((b) => ({ messageId: b.row.id, snippet: b.row.content.slice(0, 80), createdAt: b.row.createdAt })));
      showToast("后端搜索不可用，仅在已加载消息中查找");
    } finally {
      if (seq === searchSeqRef.current) setSearchState("done");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runSearch 只随 searchQuery/friendId 变；bubbles 仅后端失败时兜底读当次快照，showToast 稳定
  }, [searchQuery, friendId]);

  // 查找聊天记录实时过滤：输入即搜（250ms 防抖），不必点「查找」；清空即清结果。
  useEffect(() => {
    if (!searchOpen) return;
    const q = searchQuery.trim();
    if (!q) {
      searchSeqRef.current++;
      setSearchHits([]);
      setSearchState("idle");
      return;
    }
    const timer = setTimeout(() => void runSearch(q), 250);
    return () => clearTimeout(timer);
  }, [searchOpen, searchQuery, runSearch]);

  // ---- 上下文条口径（1.0.14）：本轮输入 = 最近一轮回复组末行的真实 usageInput，
  // 与气泡下「本条消耗」同源对账（输入 + 输出 = 消耗），不做本地估算。
  // 首轮无数据时显示「发送后显示」；窗口取朋友绑定 contextWindow，未知只显示本轮输入并标注。
  const contextEstimate = useMemo(() => {
    let used: number | null = null;
    let output: number | null = null;
    let total: number | null = null;
    for (let i = bubbles.length - 1; i >= 0; i--) {
      const row = bubbles[i].row;
      if (row.role === "assistant" && row.usageInput != null) {
        used = row.usageInput;
        output = row.usageOutput;
        total = row.usageTotal;
        break;
      }
    }
    return {
      used,
      output,
      total,
      window: init?.contextWindow ?? null,
    };
  }, [bubbles, init]);

  if (!init) {
    return (
      <div className="page chat-page" data-testid="page-chat">
        <div className="chat-empty" role="status">
          {loadError ? (
            <>
              <p className="chat-empty__hint">加载失败，聊天记录还在本机</p>
              <button type="button" className="ghost-button" data-testid="chat-load-retry"
                onClick={() => { setLoadError(false); void load().catch(() => setLoadError(true)); }}>
                重新加载
              </button>
            </>
          ) : (
            <p className="chat-empty__hint">加载中…</p>
          )}
        </div>
      </div>
    );
  }

  // 显示名备注优先（网名是 init.name，备注若后端返回则走 remark）
  const friendDisplay = displayName({
    name: init.name,
    remark: (init as { remark?: string | null }).remark ?? null,
  });
  // 状态只用点：休息中灰点，其余绿点（关作息恒绿；enabled 读后端校准值）
  const resting = isRestingEnabled(scheduleOn, { wakeStart: init.wakeStart, wakeEnd: init.wakeEnd }, now);

  return (
    <div className="page chat-page" data-testid="page-chat">
      {/* 顶栏（定版 Demo）：只留返回 / 显示名+紧贴名字的状态点 / 三点；
          无头像、无状态文字、无模型名（模型在聊天设置看）。点名字进朋友详情。 */}
      <header className="chat-topbar">
        <button type="button" className="icon-button" aria-label="返回" onClick={() => goBack("messages")}>
          <Icon name="chevron-left" size={22} />
        </button>
        <button
          type="button"
          className="chat-topbar__friend"
          aria-label={`${friendDisplay}，${resting ? "休息中" : "在线"}，查看朋友详情`}
          onClick={() => navigate(`/friend/${friendId}`)}
          data-testid="chat-topbar-friend"
        >
          <span className="chat-topbar__name">{friendDisplay}</span>
          <span
            className={`status-dot chat-topbar__dot ${resting ? "" : "status-dot--ok"}`}
            data-testid="chat-status-dot"
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="聊天设置"
          onClick={() => { setPanel("none"); setSettingsOpen(true); }}
          data-testid="chat-more"
        >
          <Icon name="more-horizontal" size={22} />
        </button>
      </header>

      <div
        className="chat-scroll"
        style={{
          // P10 聊天背景（全局 + 每位朋友单独，单朋友优先；M4 文件引用统一口径）
          backgroundImage: bgCss ?? undefined,
          backgroundSize: "cover",
          backgroundPosition: "center",
        }}
        ref={scrollRef}
        onScroll={onScroll}
        data-testid="chat-scroll"
      >
        {hasMore ? (
          <button type="button" className="chat-load-more" disabled={loadingOlder}
            data-testid="chat-load-older" onClick={() => void loadOlder()}>
            {loadingOlder ? "加载中…" : "查看更早消息"}
          </button>
        ) : null}
        {/* UI 重做轮 M6U-B：空会话开场白（人设开场白优先，否则引导语） */}
        {!hasMore && bubbles.length === 0 && streamBubbles.length === 0 && !busy ? (
          <div className="chat-empty" data-testid="chat-empty-greeting">
            {init.greeting ? (
              <div className="chat-empty__greeting">{init.greeting}</div>
            ) : (
              <p className="chat-empty__hint">还没有消息，和 {friendDisplay} 打个招呼吧</p>
            )}
          </div>
        ) : null}
        {bubbles.map((b, i) => {
          const prev = bubbles[i - 1];
          // 定版日分隔按自然日：跨天（或首条）插「今天/昨天/日期 + 时刻」，同日不插
          const showTime =
            !prev || new Date(b.row.createdAt).toDateString() !== new Date(prev.row.createdAt).toDateString();
          // 引用块视图态：已删除/目标缺失且无更早可加载 → 墓碑；目标未加载 → pending 可点加载
          let quoteView: QuoteView | null = null;
          if (b.quote) {
            const target = findQuoteTarget(bubbles, b.row.id, b.quote.text, b.quote.id);
            if (b.quote.deleted || (!target && !hasMore)) {
              quoteView = { kind: "tombstone" };
            } else {
              const authorRole = target?.role ?? b.quote.role;
              quoteView = {
                kind: target ? "link" : "pending",
                // 引用名备注优先；后端 meta 无作者时目标缺失只能按朋友显示名兜底
                author: authorRole === "user" ? "我" : friendDisplay,
                text: b.quote.text,
              };
            }
          }
          return (
            <div key={b.row.id} className="chat-msg-group">
              {showTime ? (
                <div className="chat-time-divider" data-testid={`chat-daysep-${b.row.id}`}>
                  {dayDividerLabel(b.row.createdAt, now)}
                </div>
              ) : null}
              <MessageBubble
                bubble={b}
                friendAvatar={init.avatar}
                myAvatar={myAvatar}
                memoKey={`${patSuffix}|${selfPatSuffix}|${busy}`}
                friendName={friendDisplay}
                showUsage={init.showTokenUsage}
                onUsageClick={(row) => { setPanel("none"); setTurnUsageFor(row); }}
                onTombstoneClick={() => showToast("原消息已删除")}
                showThinking={showThinkingOn}
                groupThinking={
                  isGroupFirst(bubbles, i)
                    ? (bubbles.find((x) => (b.row.replyGroupId ? x.row.replyGroupId === b.row.replyGroupId : x.row.id === b.row.id) && x.thinking)?.thinking ?? null)
                    : null
                }
                isGroupLast={isGroupLast(bubbles, i)}
                isGroupFirst={isGroupFirst(bubbles, i)}
                timeShown={showTime}
                quoteView={quoteView}
                onLongPress={(row) => setMenuFor(row)}
                onRetry={(row) => void retry(row)}
                onAvatarDetail={() => navigate(b.row.role === "user" ? "/me" : `/friend/${friendId}`)}
                onPat={() => {
                  // 拍一拍系统行（本地展示，不入库）；显示名备注优先 + 自定义后缀
                  const line = b.row.role === "user" ? `你拍了拍自己${selfPatSuffix}` : `你拍了拍${friendDisplay}${patSuffix}`;
                  setPatLines((prev) => [...prev.slice(-2), line]);
                  scrollToBottom(true);
                }}
                onQuoteClick={(bubble) => {
                  if (bubble.quote) {
                    void jumpToQuote(bubble.row.id, bubble.quote.text, bubble.quote.id);
                  }
                }}
              />
            </div>
          );
        })}
        {streamReasoning && showThinkingOn ? (
          <div className="msg-row msg-row--friend" aria-live="polite" role="status">
            {init.avatar ? (
              <img src={init.avatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
            ) : (
              <MsgAvatarPlaceholder name={friendDisplay} />
            )}
            <div className="msg-bubble-wrap">
              <div className="msg-thinking msg-thinking--streaming">
                <p className="msg-thinking__body">思考中…{streamReasoning.slice(-80)}</p>
              </div>
            </div>
          </div>
        ) : null}
        {streamBubbles.length > 0 ? (
          <div className="msg-row msg-row--friend" data-testid="stream-bubble" aria-live="polite" role="status">
            {init.avatar ? (
              <img src={init.avatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
            ) : (
              <MsgAvatarPlaceholder name={friendDisplay} />
            )}
            <div className="msg-bubble-wrap">
              {streamBubbles
                .slice(0, Math.min(revealCount + 1, streamBubbles.length))
                .map((chunk, ci) => (
                  <div className="msg-bubble msg-bubble--friend" key={`stream-${ci}-${chunk.slice(0, 24)}`}>
                    {renderRich(chunk)}
                    {ci === Math.min(revealCount + 1, streamBubbles.length) - 1 && ci === streamBubbles.length - 1 ? (
                      <span className="msg-cursor" aria-hidden="true" />
                    ) : null}
                  </div>
                ))}
            </div>
          </div>
        ) : null}
        {/* M8：生成中且尚无流式内容 → typing 三点气泡（Demo .typing） */}
        {busy && streamBubbles.length === 0 && (!streamReasoning || !showThinkingOn) ? (
          <div className="msg-row msg-row--friend" data-testid="chat-typing" aria-live="polite" role="status">
            {init.avatar ? (
              <img src={init.avatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
            ) : (
              <MsgAvatarPlaceholder name={friendDisplay} />
            )}
            <div className="msg-bubble-wrap">
              <span className="typing" aria-label="正在输入">
                <span className="typing__dot" />
                <span className="typing__dot" />
                <span className="typing__dot" />
              </span>
            </div>
          </div>
        ) : null}
        {/* M8：拍一拍系统行（本地展示，不入库） */}
        {patLines.map((line, i) => (
          <div className="msg-pat" key={`pat-${i}`} role="status">
            {line}
          </div>
        ))}
      </div>

      {!nearBottom ? (
        <button
          type="button"
          className="chat-to-bottom"
          onClick={() => scrollToBottom(true)}
          data-testid="chat-to-bottom"
        >
          <span className="chat-to-bottom__chev"><Icon name="chevron-right" size={18} /></span> 回到底部
        </button>
      ) : null}

      {quote ? (
        <div className="chat-quote" data-testid="chat-quote-bar">
          <button
            type="button"
            className="chat-quote__jump"
            aria-label="引用内容，点按跳转到原消息"
            onClick={() => void jumpToQuote(null, quote, quoteId)}
          >
            <span className="chat-quote__text">
              引用 {quoteRole === "user" ? "我" : friendDisplay}：{quote.startsWith("data:") ? "[表情]" : quote.slice(0, 60)}
            </span>
          </button>
          <button
            type="button"
            aria-label="取消引用"
            className="icon-button icon-button--sm"
            onClick={() => {
              setQuote(null);
              setQuoteId(null);
              setQuoteRole(null);
            }}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      ) : null}

      {/* 未绑模型：定版无常驻条，输入可打字，点发送才弹绑定引导（guardBound） */}
      {/* 上下文条（常驻输入框上方）：本轮输入 = 最近一轮真实 usageInput，
          与本条消耗对账（输入+输出=消耗）；70% 黄 90% 红 */}
      <button
        type="button"
        className="chat-ctxbar"
        onClick={() => { setPanel("none"); setUsageOpen(true); }}
        data-testid="chat-context-bar"
        aria-label="查看上下文占用明细"
      >
        {/* 细进度条：70% 黄 90% 红（同文案口径）；无数据时空轨 */}
        <span
          className="chat-ctxbar__track"
          {...(contextEstimate.used != null && contextEstimate.window
            ? {
                role: "progressbar" as const,
                "aria-label": "上下文占用",
                "aria-valuemin": 0,
                "aria-valuemax": contextEstimate.window,
                "aria-valuenow": Math.min(contextEstimate.used, contextEstimate.window),
              }
            : { "aria-hidden": true })}
        >
          <span
            className={`chat-ctxbar__fill ${
              contextEstimate.used != null && contextLevel(contextEstimate.used, contextEstimate.window) === "danger"
                ? "chat-ctxbar__fill--danger"
                : contextEstimate.used != null && contextLevel(contextEstimate.used, contextEstimate.window) === "warn"
                  ? "chat-ctxbar__fill--warn"
                  : ""
            }`}
            style={{
              width: `${
                contextEstimate.used != null && contextEstimate.window
                  ? Math.min(100, Math.round((contextEstimate.used / contextEstimate.window) * 100))
                  : 0
              }%`,
            }}
          />
        </span>
        <span className="chat-ctxbar__cap">
          <span className="chat-ctxbar__text">
            上下文占用
            {init.promptPackTokens > 0 ? ` · 提示词包约 ${formatTokens(init.promptPackTokens)}` : ""}
            {contextEstimate.used != null && contextLevel(contextEstimate.used, contextEstimate.window) === "danger"
              ? " · 建议压缩"
              : ""}
          </span>
          <span
            className={`chat-ctxbar__level${
              contextEstimate.used != null && contextLevel(contextEstimate.used, contextEstimate.window) === "danger"
                ? " chat-ctxbar__level--danger"
                : contextEstimate.used != null && contextLevel(contextEstimate.used, contextEstimate.window) === "warn"
                  ? " chat-ctxbar__level--warn"
                  : ""
            }`}
          >
            {contextEstimate.used == null
              ? "发送后显示"
              : contextEstimate.window
                ? `本轮输入 ${formatTokens(contextEstimate.used)} · 窗口 ${formatTokens(contextEstimate.window)} · ${
                    contextEstimate.used / contextEstimate.window < 0.01
                      ? "<1"
                      : Math.min(100, Math.round((contextEstimate.used / contextEstimate.window) * 100))
                  }%`
                : `本轮输入 ${formatTokens(contextEstimate.used)} Token · 窗口未知`}
          </span>
        </span>
      </button>

      {input.length >= MAX_MESSAGE_CHARS - 200 ? (
        <div className={`chat-char-count${input.length >= MAX_MESSAGE_CHARS ? " chat-char-count--full" : ""}`}
          data-testid="chat-char-count" role="status">
          {input.length} / {MAX_MESSAGE_CHARS} 字
        </div>
      ) : null}

      {/* 输入栏：胶囊 ≥56px，单行图标与占位垂直居中，多行贴底（CSS） */}
      <div className="chat-inputbar">
        <button
          type="button"
          className="icon-button chat-plus-btn"
          aria-label="附件面板"
          aria-expanded={panel === "attach"}
          data-testid="chat-attach"
          onClick={() => { if (voiceOn) stopVoice(false); setPanel((p) => (p === "attach" ? "none" : "attach")); }}
        >
          <InlineIcon kind="plus-circle" size={24} />
        </button>
        <div className="chat-pill">
        <textarea
          ref={inputRef}
          className="chat-input"
          rows={1}
          maxLength={MAX_MESSAGE_CHARS}
          aria-label={`发消息给${friendDisplay}`}
          placeholder={`发消息给${friendDisplay}`}
          value={input}
          onChange={(e) => setInputPersist(e.target.value)}
          data-testid="chat-input"
          onKeyDown={(e) => {
            // P14（M4 审计① P1）：「回车发送」开关真实消费（关闭则回车换行）。
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && prefs.enterSend) {
              e.preventDefault();
              if (input.trim() && !busy) void send(); // 未绑也走 send，guardBound 弹绑定引导
            }
          }}
        />
        <button
          type="button"
          className={`icon-button chat-pill-btn${voiceOn ? " chat-mic--on" : ""}`}
          aria-label={voiceOn ? "停止语音输入" : "语音输入"}
          aria-pressed={voiceOn}
          data-testid="chat-mic"
          onClick={() => (voiceOn ? stopVoice(true) : startVoice())}
        >
          <InlineIcon kind="mic" size={20} />
        </button>
        <button
          type="button"
          className="icon-button chat-pill-btn"
          aria-label="表情面板"
          aria-expanded={panel === "emoji"}
          data-testid="chat-emoji"
          onClick={() => { if (voiceOn) stopVoice(false); setPanel((p) => (p === "emoji" ? "none" : "emoji")); }}
        >
          <Icon name="smile" size={22} />
        </button>
        {busy ? (
          <button
            type="button"
            className="send-button send-button--stop"
            disabled={stopping}
            aria-label="停止生成"
            onClick={() => void stopGen()}
            data-testid="chat-stop"
          >
            <InlineIcon kind="stop" size={17} />
          </button>
        ) : (
          <button
            type="button"
            className="send-button"
            disabled={!input.trim()}
            aria-label="发送"
            onClick={() => void send()}
            data-testid="chat-send"
          >
            <InlineIcon kind="arrow-up" size={17} />
          </button>
        )}
        </div>
      </div>

      {/* 语音条（定版 panel-voice）：输入栏下方展开，与附件/表情面板互斥；
          取消 / 波形 / 计时 / 转文字，下行小字说明。附件面板「语音」与胶囊麦克风同走此条。 */}
      {voiceOn ? (
        <div className="chat-voice-panel" data-testid="chat-voice-panel">
          <div className="chat-voice-bar" data-testid="chat-voice-bar" role="status" aria-live="polite">
            <button type="button" className="ghost-button ghost-button--sm" data-testid="chat-voice-cancel"
              onClick={() => stopVoice(false)}>取消</button>
            <span className="chat-voice-bar__wave" aria-hidden="true">
              {[10, 18, 24, 14, 20].map((h, i) => (
                <i key={`voice-wave-${i}`} style={{ display: "inline-block", width: 3, height: h, marginRight: 3, borderRadius: 2, background: "var(--accent)", verticalAlign: "middle" }} />
              ))}
            </span>
            <span className="chat-voice-bar__time">{voiceClock}</span>
            <span className="chat-voice-bar__text">{voiceInterim || "正在听…"}</span>
            <button type="button" className="primary-button chat-voice-bar__done" data-testid="chat-voice-done"
              onClick={() => stopVoice(true)}>转文字</button>
          </div>
          <p style={{ fontSize: "var(--fs-cap)", color: "var(--ink-3)", margin: "8px 0 0", textAlign: "center" }}>
            系统语音识别，本地转文字，不消耗 Token；转出的文字可改再发。
          </p>
        </div>
      ) : null}

      {recOn ? (
        <div className="chat-voice-panel" data-testid="chat-record-panel">
          <div className="chat-voice-bar" data-testid="chat-record-bar" role="status" aria-live="polite">
            <button type="button" className="ghost-button ghost-button--sm" data-testid="chat-record-cancel"
              onClick={() => stopRecord(false)}>取消</button>
            <span className="chat-voice-bar__wave" aria-hidden="true">
              {[10, 18, 24, 14, 20].map((h, i) => (
                <i key={`rec-wave-${i}`} style={{ display: "inline-block", width: 3, height: h, marginRight: 3, borderRadius: 2, background: "var(--accent)", verticalAlign: "middle" }} />
              ))}
            </span>
            <span className="chat-voice-bar__time">{recClock}</span>
            <span className="chat-voice-bar__text">正在录音…</span>
            <button type="button" className="primary-button chat-voice-bar__done" data-testid="chat-record-send"
              onClick={() => stopRecord(true)}>发送语音</button>
          </div>
          <p style={{ fontSize: "var(--fs-cap)", color: "var(--ink-3)", margin: "8px 0 0", textAlign: "center" }}>
            录音只保存在本机，作为语音消息发送；最长 60 秒，到时自动发送。
          </p>
        </div>
      ) : null}

      {panel === "emoji" ? (
        <div className="chat-emoji-panel" data-testid="emoji-panel">
          {/* 定版：顶部「默认表情 / 表情包」两段切换，临时芯片降为面板底部次级行 */}
          <div className="chat-emoji-panel__tabs" role="tablist" aria-label="表情分组">
            <button type="button" role="tab" aria-selected={emojiTab === "default"}
              className={`chat-emoji-panel__tab${emojiTab === "default" ? " chat-emoji-panel__tab--active" : ""}`}
              data-testid="emoji-tab-default" onClick={() => setEmojiTab("default")}>默认表情</button>
            <button type="button" role="tab" aria-selected={emojiTab === "packs"}
              className={`chat-emoji-panel__tab${emojiTab === "packs" ? " chat-emoji-panel__tab--active" : ""}`}
              data-testid="emoji-tab-packs" onClick={() => setEmojiTab("packs")}>表情包</button>
          </div>
          <div className="chat-emoji-panel__body">
            {emojiTab === "default" ? (
              <div className="chat-emoji-panel__grid" data-testid="emoji-grid-default">
                {STICKERS.map((st) => (
                  <button type="button" key={st.char} className="chat-emoji-panel__item"
                    aria-label={`插入表情 ${st.name}`}
                    onClick={() => setInputPersist(input + st.char)}>
                    <img src={st.url} alt="" width={32} height={32} loading="lazy" decoding="async" onError={hideBrokenImg} />
                  </button>
                ))}
              </div>
            ) : (
              <>
                {/* 内置表情包（用户素材 60 个 GIF）：点击直接发为表情消息；
                    与「默认表情」点选插入文本字符区分，文本发送不受影响。 */}
                <div className="chat-emoji-pack" data-testid="emoji-pack-builtin">
                  <div className="chat-emoji-pack__title">内置表情包 · 点选直接发送</div>
                  <div className="chat-emoji-pack__grid">
                    {STICKERS.map((st) => (
                      <button type="button" key={st.char} className="chat-emoji-pack__item"
                        aria-label={`发送表情 ${st.name.replace(/\.gif$/, "")}`}
                        data-testid={`builtin-sticker-${st.char}`}
                        onClick={() => void sendEmojiMessage(() => stickerDataUrl(st))}>
                        <img src={st.url} alt="" width={40} height={40} loading="lazy" decoding="async" onError={hideBrokenImg} />
                      </button>
                    ))}
                  </div>
                </div>
                {packEmojis.map((pack) => (
                <div className="chat-emoji-pack" key={pack.packName} data-testid={`emoji-pack-${pack.packName}`}>
                  <div className="chat-emoji-pack__title">{pack.packName}</div>
                  <div className="chat-emoji-pack__grid">
                    {pack.items.map(([name, dataUrl]) => (
                      <button type="button" key={name} className="chat-emoji-pack__item"
                        aria-label={`发送表情 ${name}`}
                        onClick={() => void sendEmojiMessage(async () => dataUrl)}>
                        <img src={dataUrl} alt={name} onError={hideBrokenImg} />
                      </button>
                    ))}
                  </div>
                </div>
                ))}
                {/* 插件宿主 chat.emoji：表情包段内（定版位置）；无插件保留克制空态→插件中心 */}
                <div className="chat-emoji-pack" data-testid="emoji-pack-plugins">
                  <div className="chat-emoji-pack__grid">
                    <PluginSlot id="chat.emoji" friendId={friendId} onAction={() => setPanel("none")} />
                  </div>
                </div>
              </>
            )}
          </div>
          {/* 临时提示词芯片（定版开关态 .pack-chip-on）：点选插入输入框、再点移除，
              发送后清选，仅本次；来源=已启用插件包条目 + 我的提示词包（停用也可临时用）。 */}
          <div className="prompt-chips" data-testid="chat-prompt-chips">
            <span className="prompt-chips__label">临时提示词 · 仅本次</span>
            {(() => {
              const chips = [
                ...packPrompts.map((c) => ({ packName: c.packName, label: c.label, text: c.text, scope: c.scope })),
                ...dbPacks
                  .filter((pk) => pk.scope === "global" || pk.friendId === friendId)
                  .map((pk) => ({ packName: pk.name, label: pk.name, text: pk.content, scope: pk.scope })),
              ];
              if (chips.length === 0) return <span className="prompt-chips__empty">未启用提示词包</span>;
              return chips.map((c, i) => {
                const key = `${c.packName}|${c.label}|${c.text}`;
                const on = tempChips.has(key);
                return (
                  <button type="button" key={`${key}-${i}`}
                    className={`prompt-chips__item${on ? " prompt-chips__item--on pack-chip-on" : ""}`}
                    data-testid={`prompt-chip-${i}`}
                    aria-pressed={on}
                    style={on ? { background: "var(--accent)", color: "var(--accent-ink, #fff)", fontWeight: 600 } : undefined}
                    title={`${c.packName} · ${c.scope === "global" ? "全局" : "仅本朋友"}（点选临时插入，仅本次发送）`}
                    onClick={() => {
                      if (on) {
                        setTempChips((prev) => { const next = new Set(prev); next.delete(key); return next; });
                        setInputPersist(input.replace(c.text, ""));
                        showToast(`已取消临时插入：${c.label}`);
                      } else {
                        setTempChips((prev) => new Set(prev).add(key));
                        if (!input.includes(c.text)) setInputPersist(input + c.text);
                        showToast(`已临时插入「${c.label}」，仅下一次发送生效`);
                      }
                    }}>
                    {c.label}
                  </button>
                );
              });
            })()}
          </div>
        </div>
      ) : null}

      {panel === "attach" ? (
        <div className="chat-attach-panel" data-testid="attach-panel">
          {/* 定版附件九宫格：M9⑪ 后端已开放图片/拍照/文件/位置（8MB 上限，压缩后上行） */}
          <div className="chat-attach-panel__grid">
            <button type="button" className="chat-attach-panel__item" data-testid="attach-image"
              onClick={() => imagePickRef.current?.click()}>
              <span className="chat-attach-panel__ic"><Icon name="image" size={20} /></span>图片
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-camera"
              onClick={() => cameraPickRef.current?.click()}>
              <span className="chat-attach-panel__ic"><InlineIcon kind="camera" /></span>拍照
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-file"
              onClick={() => filePickRef.current?.click()}>
              <span className="chat-attach-panel__ic"><InlineIcon kind="file" /></span>文件
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-voice"
              onClick={() => void startRecord()}>
              <span className="chat-attach-panel__ic"><InlineIcon kind="mic" /></span>语音
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-location"
              onClick={() => { setPanel("none"); setLocationOpen(true); }}>
              <span className="chat-attach-panel__ic"><InlineIcon kind="pin" /></span>位置
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-compress"
              disabled={compressing}
              onClick={() => { setPanel("none"); void compressNow(); }}>
              <span className="chat-attach-panel__ic"><Icon name="sparkles" size={20} /></span>{compressing ? "压缩中…" : "压缩上下文"}
            </button>
            <button type="button" className="chat-attach-panel__item" data-testid="attach-friend-card"
              onClick={() => { setPanel("none"); void sendText(`${FRIEND_CARD_PREFIX}${friendDisplay}`, false); }}>
              <span className="chat-attach-panel__ic"><Icon name="user" size={20} /></span>朋友名片
            </button>
            {/* 插件宿主 chat.attach：内置项之后的网格位（定版位置，最多 4 个，超出折叠） */}
            <PluginSlot id="chat.attach" friendId={friendId} onAction={() => setPanel("none")} />
            {/* 定版附件九宫格内置 7 项到此为止：提示词包入口在聊天设置/表情芯片，不进附件面板增项 */}
          </div>
        </div>
      ) : null}

      {menuFor ? (
        <Sheet onClose={() => setMenuFor(null)} title={<>消息操作</>}>
            <p className="sheet__hint chat-menu-preview">{menuFor.contentType === "emoji" ? "[表情]" : attachLabel(menuFor) ?? menuFor.content.slice(0, 80)}</p>
            <div className="leave-actions chat-menu-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-quote"
                onClick={() => {
                  const quoteText = (attachLabel(menuFor) ?? menuFor.content).slice(0, 60);
                  setQuote(quoteText);
                  setQuoteId(menuFor.id);
                  setQuoteRole(menuFor.role);
                  persistDraft(input, quoteText);
                  setMenuFor(null);
                }}
              >
                <span className="chat-menu-item__ic"><Icon name="message-circle" size={20} /></span>引用回复
              </button>
              {attachLabel(menuFor) ? null : (
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-speak"
                onClick={() => {
                  if (!speak(menuFor.content, prefs.ttsRate, prefs.ttsVoice)) showToast("当前设备不支持朗读");
                  setMenuFor(null);
                }}
              >
                <span className="chat-menu-item__ic"><InlineIcon kind="volume" size={20} /></span><span>朗读<small className="menu-item__hint">本地语音合成</small></span>
              </button>
              )}
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-copy"
                onClick={() => {
                  const text = attachLabel(menuFor) ?? menuFor.content;
                  setMenuFor(null);
                  if (!navigator.clipboard) { showToast("这台设备不支持复制"); return; }
                  void navigator.clipboard.writeText(text).then(
                    () => showToast("已复制"),
                    () => showToast("复制没成功，再试一次"),
                  );
                }}
              >
                <span className="chat-menu-item__ic"><InlineIcon kind="copy" size={20} /></span>复制文字
              </button>
              {/* 定版：重新发送仅自己消息（对方消息重生成走聊天设置）；表情消息不重发文本 */}
              {menuFor.role === "user" && menuFor.contentType === "text" && !attachLabel(menuFor) ? (
                <button type="button" className="ghost-button" data-testid="msg-action-retry"
                  onClick={() => { const row = menuFor; setMenuFor(null); void sendText(row.content, false); }}>
                  <span className="chat-menu-item__ic"><Icon name="rotate-ccw" size={20} /></span><span>重新发送<small className="menu-item__hint">会再消耗一轮 Token</small></span>
                </button>
              ) : null}
              {/* 插件宿主 message.actions：内置动作之后、删除之前（删除恒为末项） */}
              <PluginSlot id="message.actions" friendId={friendId} onAction={() => setMenuFor(null)} />
              <button
                type="button"
                className="danger-button"
                data-testid="msg-action-delete"
                onClick={() => {
                  if (!lockAction("delete-message")) return;
                  const id = menuFor.id;
                  setMenuFor(null);
                  void chatApi
                    .deleteMessage(friendId, id)
                    .then(() => {
                      // 删除成功才取消引用，失败保留引用不误伤草稿
                      if (quoteId === id) {
                        setQuote(null); setQuoteId(null); setQuoteRole(null);
                        showToast("被引用的原消息已删除，引用已取消");
                      }
                      return load();
                    })
                    .catch(() => showToast("删除失败"));
                }}
              >
                <span className="chat-menu-item__ic"><InlineIcon kind="trash" size={20} /></span>删除这条
              </button>
            </div>
        </Sheet>
      ) : null}

      {settingsOpen ? (
        <Sheet onClose={() => setSettingsOpen(false)} title={<>聊天设置</>} tall>
            <p className="sheet__hint">
              本会话累计 Token {formatTokens(init.usage.session.totalTokens)}（{init.usage.session.turns} 次回复）·
              绑定模型 {init.model ?? "未绑定"}（上下文窗口 {init.contextWindow != null ? formatTokens(init.contextWindow) : "未知"}）·
              记忆注入上限 {formatTokens(MEMORY_INJECT_CAP)} Token（仅记忆三层）
            </p>
            <div className="chat-pat-row">
              <label className="chat-setting__lab" htmlFor="chat-pat-suffix">
                拍一拍后缀
                <small className="chat-setting__sub">
                  双击头像拍一拍，预览：你拍了拍{friendDisplay}{patSuffix}（留空只显示名字）
                </small>
              </label>
              <input id="chat-pat-suffix" className="text-input chat-pat-row__input"
                data-testid="chat-pat-suffix" value={patSuffix} maxLength={12}
                autoComplete="off" placeholder="的肩膀"
                onChange={(e) => { setPatSuffixState(e.target.value); writePatSuffix(friendId, e.target.value); }}
                onFocus={() => { patSuffixBaseRef.current = patSuffix; }}
                onBlur={() => { const v = patSuffix; void persistSchedule({ patSuffix: v }).then((ok) => { if (!ok) { setPatSuffixState(patSuffixBaseRef.current); writePatSuffix(friendId, patSuffixBaseRef.current); } }); }} />
            </div>
            <div className="chat-setting-links">
              <button type="button" className="ghost-button" data-testid="chat-setting-memory"
                onClick={() => { setSettingsOpen(false); setMemoryOpen(true); }}>
                记忆{memoryCount != null ? `（${memoryCount} 条）` : ""}
              </button>
              <button type="button" className="ghost-button" data-testid="chat-setting-packs"
                onClick={() => { setSettingsOpen(false); setPacksOpen(true); }}>
                提示词包（已启用 {packList.length} 个）
              </button>
              <button type="button" className="ghost-button" data-testid="chat-setting-search"
                onClick={() => { setSettingsOpen(false); setSearchOpen(true); }}>查找聊天记录</button>
              <button type="button" className="ghost-button" data-testid="chat-setting-appearance"
                onClick={() => { setSettingsOpen(false); navigate("/appearance"); }}>聊天背景与气泡</button>
            </div>
            <div className="leave-actions">
              <button type="button" className="ghost-button" disabled={compressing}
                data-testid="chat-compress-now" onClick={() => void compressNow()}>
                {compressing ? "压缩中…" : "立即压缩上下文"}<small className="menu-item__hint">旧对话压成摘要，释放占用</small>
              </button>
            </div>
            {/* 作息总开关（后端 schedule.enabled）：关=没有作息，恒绿点随时聊；
                开=按起床/睡觉时段走，时段外灰点，并看「休息时回复」子设置 */}
            <label className="switch-row" data-testid="chat-schedule-row">
              <span className="chat-setting__lab">
                作息
                <small className="chat-setting__sub">
                  {scheduleOn
                    ? `开启：按 ${init.wakeStart}–${init.wakeEnd} 时段走，时段外灰点`
                    : "已关闭：这位朋友没有作息，恒绿点，随时都能聊"}
                </small>
              </span>
              <input type="checkbox" data-testid="chat-schedule-toggle" checked={scheduleOn}
                onChange={(e) => {
                  const on = e.target.checked;
                  const prev = scheduleOn;
                  setScheduleOn(friendId, on);
                  setScheduleOnState(on);
                  setNow(new Date());
                  // M9②：总开关真入库（进备份；localStorage 仅即时状态点）；失败回滚本地态
                  void persistSchedule({ enabled: on }).then((ok) => {
                    if (!ok) { setScheduleOn(friendId, prev); setScheduleOnState(prev); }
                  });
                }} />
            </label>
            {scheduleOn ? (
              <div className="chat-rest-modes" role="radiogroup" aria-label="休息时回复" data-testid="chat-rest-modes">
                <p className="chat-setting__lab">休息时回复</p>
                {([["normal", "正常回复", "休息时段照常发送"],
                   ["sleepy", "困倦简短", "照常发送，发送时提示"],
                   ["offline", "不回，等在线", "前端拦截不发送，不耗 Token"]] as Array<[RestReplyMode, string, string]>)
                  .map(([mode, label, sub]) => (
                  <label className="chat-rest-modes__row" key={mode}>
                    <input type="radio" name="chat-rest-mode" data-testid={`chat-rest-mode-${mode}`}
                      checked={restMode === mode}
                      onChange={() => { const prev = restMode; setRestReplyMode(friendId, mode); setRestModeState(mode); void persistSchedule({ restReply: mode }).then((ok) => { if (!ok) { setRestReplyMode(friendId, prev); setRestModeState(prev); } }); }} />
                    <span>{label}<small className="chat-setting__sub">{sub}</small></span>
                  </label>
                ))}
              </div>
            ) : null}
            <label className="switch-row" data-testid="chat-show-thinking">
              <span>显示思考过程<small>默认关；与「设置 → 聊天 → 显示模型思考」是同一个开关，改一处两处同步</small></span>
              <input type="checkbox" checked={showThinkingOn}
                onChange={(e) => {
                  const on = e.target.checked;
                  setShowThinkingOn(on);
                  void api.settingSet(SETTING_KEYS.showThinking, on ? "1" : "0").catch(() => {
                    setShowThinkingOn(!on);
                    showToast("设置保存失败，已还原");
                  });
                }} />
            </label>
            <div className="leave-actions">
              <button type="button" className="ghost-button"
                onClick={() => { setSettingsOpen(false); navigate(`/friend-edit/${friendId}`); }}>
                编辑人设与模型
              </button>
              <button type="button" className="ghost-button" data-testid="chat-regenerate"
                onClick={regenerateLast}>重新生成上一条回复<small className="menu-item__hint">会再消耗一轮 Token</small></button>
              <PluginSlot id="chat.settings" friendId={friendId} onAction={() => setSettingsOpen(false)} />
              <button type="button" className="danger-button" data-testid="chat-clear-open"
                onClick={() => setClearConfirm(true)}>清空聊天记录</button>
              <button type="button" className="ghost-button" onClick={() => setSettingsOpen(false)}>关闭</button>
            </div>
        </Sheet>
      ) : null}

      {/* M9⑪：附件隐藏选择器与位置弹层 */}
      <input ref={imagePickRef} type="file" accept="image/*" hidden data-testid="attach-image-input"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          const tooLarge = fileTooLarge(f, FILE_LIMITS.attachImage, "图片附件");
          if (tooLarge) { showToast(tooLarge); return; }
          try {
            const { full } = await compressImage(f);
            await sendAttachment("image", full);
          } catch {
            showToast("图片处理失败，请重试");
          }
        }} />
      <input ref={cameraPickRef} type="file" accept="image/*" capture="environment" hidden data-testid="attach-camera-input"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          const tooLarge = fileTooLarge(f, FILE_LIMITS.attachImage, "拍照附件");
          if (tooLarge) { showToast(tooLarge); return; }
          try {
            const { full } = await compressImage(f);
            await sendAttachment("camera", full);
          } catch {
            showToast("拍照处理失败，请重试");
          }
        }} />
      <input ref={filePickRef} type="file" hidden data-testid="attach-file-input"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          const tooLarge = fileTooLarge(f, FILE_LIMITS.attachFile, "文件附件");
          if (tooLarge) { showToast(tooLarge); return; }
          const reader = new FileReader();
          reader.onload = () => void sendAttachment("file", String(reader.result), f.name);
          reader.onerror = () => showToast("文件读取失败，请重试");
          reader.readAsDataURL(f);
        }} />
      {locationOpen ? (
        <Sheet onClose={() => setLocationOpen(false)} title={<>所在位置</>}>
          <p className="sheet__hint">输入地点名称（如「西湖断桥」），作为位置消息发送给 {friendDisplay}。</p>
          <div className="chiprow" role="group" aria-label="常用位置">
            {["老城区 · 梧桐街", "江边公园", "市图书馆"].map((loc) => (
              <button type="button" key={loc} data-testid={`location-preset-${loc}`}
                aria-pressed={locationText === loc} onClick={() => setLocationText(loc)}>{loc}</button>
            ))}
          </div>
          <input className="text-input" data-testid="location-input" aria-label="地点名称" value={locationText} maxLength={60}
            placeholder="地点名称" autoComplete="off" onChange={(e) => setLocationText(e.target.value)} />
          <div className="leave-actions">
            <button type="button" className="primary-button" data-testid="location-send"
              disabled={!locationText.trim()}
              onClick={() => {
                const v = locationText.trim();
                if (!v) return;
                // 发送成功才关抽屉清输入，失败保留地点可重试
                void sendAttachment("location", v).then((ok) => {
                  if (ok) { setLocationOpen(false); setLocationText(""); }
                });
              }}>发送</button>
            <button type="button" className="ghost-button" onClick={() => setLocationOpen(false)}>取消</button>
          </div>
        </Sheet>
      ) : null}
      {usageOpen ? (
        <Sheet onClose={() => setUsageOpen(false)} title={<>上下文占用明细</>}>
            {ctxLoadError ? <p className="form-error" role="alert">分层用量读取失败，关掉重开再试；累计与今日用量仍为真实值。</p> : null}
            <ul className="usage-list" data-testid="usage-detail">
              <li>
                本轮输入 {formatTokens(contextEstimate.used)} Token
                {contextEstimate.output != null && contextEstimate.total != null
                  ? ` + 输出 ${formatTokens(contextEstimate.output)} = 本条消耗 ${formatTokens(contextEstimate.total)} Token（与气泡下一致）`
                  : ""}
                {contextEstimate.window && contextEstimate.used != null
                  ? `，占模型窗口 ${formatTokens(contextEstimate.window)} 的 ${Math.min(100, Math.round((contextEstimate.used / contextEstimate.window) * 100))}%`
                  : "（窗口未知，服务商未标注，不做推测）"}
                。超过 70% 变黄、90% 变红并提示压缩。
              </li>
              {/* 对账口径：后端 personaTokens 含提示词包块，故人设行拆净人设（persona−pack），
                  提示词包单列但已计入三项合计的人设项、不重复加；思考不发送、不计入合计；
                  三项合计=人设（含包）+记忆+历史，与后端 total 同口径。 */}
              <li>人设与世界设定（估算）：{ctxUsage ? `${formatTokens(Math.max(0, ctxUsage.personaTokens - (ctxUsage.promptPackTokens ?? 0)))} Token` : ctxLoadError ? "读取失败" : "加载中…"}{ctxUsage && (ctxUsage.promptPackTokens ?? 0) > 0 ? `（净人设，已扣除下方提示词包；人设项合计 ${formatTokens(ctxUsage.personaTokens)} Token）` : ""}</li>
              <li>记忆注入（估算，上限 {formatTokens(MEMORY_INJECT_CAP)}，仅记忆三层）：{ctxUsage ? `${formatTokens(ctxUsage.memoryTokens)} Token` : ctxLoadError ? "读取失败" : "加载中…"}{memStats ? `（本轮注入约 ${formatTokens(memStats.lastInjectTokens)}）` : ""}</li>
              <li>提示词包（已启用 {packList.length} 个）：约 {formatTokens(init.promptPackTokens)} Token（已计入上方人设项与三项合计，不重复加；不占记忆的 {formatTokens(MEMORY_INJECT_CAP)}）</li>
              <li>对话历史与摘要（估算，与发送同窗口）：{ctxUsage ? `${formatTokens(ctxUsage.historyTokens)} Token` : ctxLoadError ? "读取失败" : "加载中…"}</li>
              <li>思考过程（估算，历史消息内）：{ctxUsage ? `${formatTokens(ctxUsage.thinkingTokens)} Token` : ctxLoadError ? "读取失败" : "加载中…"}（不随请求发送，不计入下方合计）</li>
              <li>三项合计（估算，人设含提示词包＋记忆＋历史{ctxUsage?.fromLastRound ? "，按最近一轮真实组装" : ""}）：{ctxUsage ? `${formatTokens(ctxUsage.personaTokens + ctxUsage.memoryTokens + ctxUsage.historyTokens)} Token` : "—"}{ctxUsage?.contextWindow ? ` / 模型窗口 ${formatTokens(ctxUsage.contextWindow)}` : "（窗口未知）"}</li>
              {ctxUsage && contextEstimate.used != null ? (
                <li>
                  与本轮输入的差额：估算{ctxUsage.personaTokens + ctxUsage.memoryTokens + ctxUsage.historyTokens >= contextEstimate.used ? "多" : "少"}约 {formatTokens(Math.abs(ctxUsage.personaTokens + ctxUsage.memoryTokens + ctxUsage.historyTokens - contextEstimate.used))} Token
                  （分层是本地粗估、真实输入以服务商计数为准，两者口径不同，差额只作参考）
                </li>
              ) : null}
              <li>
                本对话累计（真实用量）：入 {formatTokens(init.usage.session.inputTokens)} / 出 {formatTokens(init.usage.session.outputTokens)} /
                合计 {formatTokens(init.usage.session.totalTokens)}（{init.usage.session.turns} 次回复）；
                近 7 天 {formatTokens(init.usage.last7Days.totalTokens)}，近 30 天 {formatTokens(init.usage.last30Days.totalTokens)}
              </li>
              <li>
                今日消耗（真实用量）：{formatTokens(init.usage.todayTokens)} Token（日提醒阈值 {formatTokens(init.usage.dailyWarnTokens)}）
                {init.usage.todayTokens >= init.usage.dailyWarnTokens ? (
                  <span className="msg-usage-warn">已超阈值，注意控制用量</span>
                ) : null}
              </li>
              {compressResult ? (
                <li>最近压缩：整理 {compressResult.merged} 条 · 清理 {compressResult.pruned} 条 · 升层 {compressResult.promoted} 条</li>
              ) : null}
            </ul>
            <p className="sheet__hint">
              {formatTokens(MEMORY_INJECT_CAP)} 只管记忆注入：人设与世界设定、已启用提示词包、对话历史与摘要另行计入。
              压缩把旧对话压成摘要，记忆锚点不受影响。累计/今日/本轮输入只来自接口真实用量；
              上面三项分层是估算，只作占比参考，不计量；思考过程不发送、不在合计内。
            </p>
            <div className="leave-actions">
              <button type="button" className="ghost-button" disabled={compressing}
                data-testid="chat-ctx-compress" onClick={() => void compressNow()}>
                {compressing ? "压缩中…" : "立即压缩上下文"}
              </button>
              <button type="button" className="ghost-button" onClick={() => setUsageOpen(false)}>关闭</button>
            </div>
        </Sheet>
      ) : null}

      {turnUsageFor ? (
        <Sheet onClose={() => setTurnUsageFor(null)} title={<>本条用量</>}>
            <ul className="usage-list" data-testid="turn-usage-detail">
              <li>输入 Token：{turnUsageFor.usageInput != null ? formatTokens(turnUsageFor.usageInput) : "服务商未返回"}</li>
              <li>输出 Token（含思考）：{turnUsageFor.usageOutput != null ? formatTokens(turnUsageFor.usageOutput) : "服务商未返回"}</li>
              <li>合计：{turnUsageFor.usageTotal != null ? formatTokens(turnUsageFor.usageTotal) : "服务商未返回"}</li>
              {cachedOf(turnUsageFor.meta) != null ? <li>缓存命中：{formatTokens(cachedOf(turnUsageFor.meta))}</li> : null}
              <li>来源：{turnUsageFor.usageSource ? `接口 usage 返回（${turnUsageFor.usageSource}）` : "服务商未返回用量"}</li>
              {turnUsageFor.model ? <li>模型：{turnUsageFor.model}</li> : null}
            </ul>
            <p className="sheet__hint">计数只来自接口真实用量，不做本地估算。</p>
            <button type="button" className="ghost-button" onClick={() => setTurnUsageFor(null)}>关闭</button>
        </Sheet>
      ) : null}

      {memoryOpen ? (
        <Sheet onClose={() => setMemoryOpen(false)} title={<>记忆</>} tall>
            <p className="sheet__hint">
              沿用桌面版 NMAFC 三层衰减，本地运行、不调模型、不耗 Token。每位朋友一份，互不串话。
              {memoryCount != null ? `当前共 ${memoryCount} 条记忆。` : ""}
            </p>
            {memLoadError ? <p className="form-error" role="alert">记忆读取失败，下方条数与锚点列表可能不完整，关掉重开再试。</p> : null}
            <ul className="usage-list" data-testid="memory-detail">
              <li>① 核心锚点 · 长期保留：{memStats ? `${memStats.anchorCount} 条` : ctxLoadError ? "读取失败" : "加载中…"}</li>
              <li>② 活跃上下文 · 随对话更新：{memStats ? `${memStats.activeCount} 条` : ctxLoadError ? "读取失败" : "加载中…"}</li>
              <li>③ 临时状态 · 当下情绪与场景：{memStats ? `${memStats.ephemeralCount} 条` : ctxLoadError ? "读取失败" : "加载中…"}</li>
              <li>对话摘要：{memStats ? `${memStats.summaryCount} 条` : ctxLoadError ? "读取失败" : "加载中…"}；每轮注入上限 {formatTokens(MEMORY_INJECT_CAP)} Token · 只算记忆三层；本轮注入量（估算）{memStats ? `约 ${formatTokens(memStats.lastInjectTokens)} Token` : ctxLoadError ? "读取失败" : "加载中…"}</li>
            </ul>
            <p className="sheet__hint">
              不占这 {formatTokens(MEMORY_INJECT_CAP)} 的：人设与世界设定、已启用提示词包、最近 15 条对话与摘要。
              超限时先裁临时状态、再裁活跃命中的低权重条，核心锚点最后裁；单条记忆最长 120 字。
              锚点为核心锚点层（长期保留），下方可查看 / 添加 / 删除 / 清空，全部走后端记忆接口。
            </p>
            <div className="anchor-ops" data-testid="memory-anchor-ops">
              <div className="chat-search-row">
                <input className="text-input chat-search-row__input" data-testid="memory-anchor-input" aria-label="手动添加一条记忆锚点"
                  value={anchorInput} maxLength={120} placeholder="手动添加一条锚点（最长 120 字）" autoComplete="off"
                  onChange={(e) => setAnchorInput(e.target.value)} />
                <button type="button" className="primary-button" data-testid="memory-anchor-add"
                  disabled={!anchorInput.trim() || anchorSaving}
                  onClick={() => {
                    const v = anchorInput.trim();
                    if (!v || anchorSaving) return;
                    setAnchorSaving(true);
                    void m9Api.memoryAnchorAdd(friendId, v).then(() => { setAnchorInput(""); reloadMemory(); showToast("锚点已添加"); }).catch((e) => showToast(String(e))).finally(() => setAnchorSaving(false));
                  }}>{anchorSaving ? "添加中…" : "添加"}</button>
              </div>
              <ul className="usage-list" data-testid="memory-anchor-list">
                {memEntries.filter((e) => e.layer === 0).map((e) => (
                  <li key={e.id}>
                    {e.content}
                    <button type="button" className="ghost-button" data-testid="memory-anchor-del"
                      onClick={() => { void m9Api.memoryAnchorDelete(friendId, e.id).then(() => reloadMemory()).catch(() => showToast("删除锚点没成功，再试一次")); }}>删除</button>
                  </li>
                ))}
                {memEntries.filter((e) => e.layer === 0).length === 0 ? <li>{memLoadError ? "锚点读取失败" : "还没有核心锚点"}</li> : null}
              </ul>
              {anchorClearConfirm ? (
                <span className="form-actions">
                  <button type="button" className="ghost-button" onClick={() => setAnchorClearConfirm(false)}>取消</button>
                  <button type="button" className="danger-button" data-testid="memory-anchor-clear-confirm"
                    onClick={() => { if (!lockAction("anchor-clear")) return; setAnchorClearConfirm(false); void m9Api.memoryAnchorClear(friendId).then((n) => { reloadMemory(); showToast(`已清空 ${n} 条锚点`); }).catch(() => showToast("清空锚点没成功，再试一次")); }}>确认清空锚点</button>
                </span>
              ) : (
                <button type="button" className="danger-button" data-testid="memory-anchor-clear"
                  disabled={memEntries.filter((e) => e.layer === 0).length === 0}
                  onClick={() => setAnchorClearConfirm(true)}>清空核心锚点</button>
              )}
            </div>
            <button type="button" className="ghost-button" onClick={() => setMemoryOpen(false)}>关闭</button>
        </Sheet>
      ) : null}

      {packsOpen ? (
        <Sheet onClose={() => setPacksOpen(false)} title={<>提示词包</>}>
            <p className="sheet__hint">
              启用的包每轮自动注入，占用计入上下文条（不占记忆的 {formatTokens(MEMORY_INJECT_CAP)}）；
              表情面板底部的临时芯片只插入一次、仅本次。
            </p>
            {packList.length === 0 && dbPacks.length === 0 ? (
              <div className="chat-panel-empty" data-testid="packs-empty">
                <p>还没有已启用的提示词包</p>
              </div>
            ) : (
              <ul className="usage-list" data-testid="packs-detail">
                {dbPacks.map((pack, idx) => (
                  <li key={pack.id} data-testid="db-pack-item">
                    {pack.name} · {pack.scope === "global" ? "全局" : "仅本朋友"} · {pack.enabled ? "自动注入" : "已停用"}
                    <button type="button" className="ghost-button" data-testid="db-pack-toggle" disabled={packBusyId === pack.id}
                      onClick={() => { if (packBusyId) return; setPackBusyId(pack.id); void m9Api.promptPackSetEnabled(pack.id, !pack.enabled).then(reloadDbPacks).catch(() => showToast("提示词包切换没成功，再试一次")).finally(() => setPackBusyId(null)); }}>
                      {pack.enabled ? "停用" : "启用"}</button>
                    <button type="button" className="ghost-button" data-testid="db-pack-up" disabled={idx === 0 || packBusyId != null}
                      onClick={() => {
                        if (packBusyId) return;
                        setPackBusyId(pack.id);
                        const ids = dbPacks.map((p) => p.id);
                        [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
                        void m9Api.promptPackReorder(ids).then(reloadDbPacks).catch(() => showToast("排序没成功，再试一次")).finally(() => setPackBusyId(null));
                      }}>上移</button>
                    <button type="button" className="ghost-button" data-testid="db-pack-down" disabled={idx === dbPacks.length - 1 || packBusyId != null}
                      onClick={() => {
                        if (packBusyId) return;
                        setPackBusyId(pack.id);
                        const ids = dbPacks.map((p) => p.id);
                        [ids[idx + 1], ids[idx]] = [ids[idx], ids[idx + 1]];
                        void m9Api.promptPackReorder(ids).then(reloadDbPacks).catch(() => showToast("排序没成功，再试一次")).finally(() => setPackBusyId(null));
                      }}>下移</button>
                    <button type="button" className="ghost-button" data-testid="db-pack-del" disabled={packBusyId === pack.id}
                      onClick={() => { if (packBusyId || !lockAction(`pack-del-${pack.id}`)) return; setPackBusyId(pack.id); void m9Api.promptPackDelete(pack.id).then(() => { reloadDbPacks(); showToast("已删除"); }).catch(() => showToast("删除提示词包没成功，再试一次")).finally(() => setPackBusyId(null)); }}>删除</button>
                  </li>
                ))}
                {packList.map((pack) => (
                  <li key={pack.id}>
                    {pack.name} · {pack.scope === "global" ? "全局" : "仅本朋友"} · {pack.entries} 条（插件包，管理在插件中心）
                  </li>
                ))}
                <li>本轮自动注入占用：约 {formatTokens(init.promptPackTokens)} Token（后端估算）</li>
              </ul>
            )}
            <button type="button" className="ghost-button" data-testid="db-pack-new"
              onClick={() => setPackFormOpen((v) => !v)}>{packFormOpen ? "收起新建" : "新建提示词包"}</button>
            {packFormOpen ? (
              <div className="pack-form" data-testid="db-pack-form">
                <input className="text-input" data-testid="db-pack-name" aria-label="提示词包名称" placeholder="名称（如：说话风格）" maxLength={30}
                  value={packForm.name} onChange={(e) => setPackForm({ ...packForm, name: e.target.value })} />
                <textarea className="text-input" data-testid="db-pack-content" aria-label="提示词包内容" placeholder="提示词内容" maxLength={2000}
                  value={packForm.content} onChange={(e) => setPackForm({ ...packForm, content: e.target.value })} />
                <SelectSheet
                  title="提示词包适用范围"
                  ariaLabel="提示词包适用范围"
                  triggerClassName="text-input"
                  testId="db-pack-scope"
                  value={packForm.scope}
                  options={[
                    { value: "global", label: "全局（所有朋友）" },
                    { value: "friend", label: "仅本朋友" },
                  ]}
                  onChange={(scope) => setPackForm({ ...packForm, scope })}
                />
                <button type="button" className="primary-button" data-testid="db-pack-save"
                  disabled={!packForm.name.trim() || !packForm.content.trim() || packSaving}
                  onClick={() => {
                    if (packSaving) return;
                    setPackSaving(true);
                    void m9Api.promptPackSave({
                      name: packForm.name.trim(),
                      content: packForm.content.trim(),
                      scope: packForm.scope,
                      friendId: packForm.scope === "friend" ? friendId : null,
                      enabled: true,
                    }).then(() => { setPackForm({ name: "", content: "", scope: "global" }); setPackFormOpen(false); reloadDbPacks(); showToast("提示词包已创建"); }).catch((e) => showToast(String(e))).finally(() => setPackSaving(false));
                  }}>{packSaving ? "保存中…" : "保存并启用"}</button>
              </div>
            ) : null}
            <p className="sheet__hint">启用 = 每轮自动注入（按生效范围）；停用即不注入。表情面板底部的临时芯片只插入一次、仅本次。插件包在插件中心管理。</p>
            <div className="leave-actions">
              <button type="button" className="ghost-button" data-testid="packs-go-plugins"
                onClick={() => { setPacksOpen(false); navigate("/plugins"); }}>去插件中心获取提示词包</button>
              <button type="button" className="ghost-button" onClick={() => setPacksOpen(false)}>关闭</button>
            </div>
        </Sheet>
      ) : null}

      {searchOpen ? (
        <Sheet onClose={() => setSearchOpen(false)} title={<>查找聊天记录</>} tall>
            <p className="sheet__hint">与{friendDisplay}的聊天记录 · 点按定位</p>
            <div className="chat-search-row">
              <input className="text-input chat-search-row__input" data-testid="chat-search-input" aria-label="查找聊天记录"
                value={searchQuery} placeholder={`查找与${friendDisplay}的聊天记录`} autoComplete="off"
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void runSearch(); }} />
              <button type="button" className="primary-button" data-testid="chat-search-go"
                disabled={searchState === "loading"} onClick={() => void runSearch()}>
                {searchState === "loading" ? "查找中…" : "查找"}
              </button>
            </div>
            {searchState === "idle" ? (
              <div className="chat-panel-empty" data-testid="chat-search-idle"><p>输入关键词查找与{friendDisplay}的聊天记录</p></div>
            ) : searchState === "done" && searchHits.length === 0 ? (
              <div className="chat-panel-empty" data-testid="chat-search-empty"><p>{searchQuery.trim() ? `没有找到「${searchQuery.trim()}」` : "还没有聊天记录"}</p></div>
            ) : (
              <ul className="usage-list chat-search-results" data-testid="chat-search-results">
                {searchHits.map((hit) => (
                  <li key={hit.messageId}>
                    <button type="button" className="chat-search-hit" data-testid={`chat-search-hit-${hit.messageId}`}
                      onClick={() => { setSearchOpen(false); void jumpToId(hit.messageId); }}>
                      <span className="chat-search-hit__text">{hit.snippet}</span>
                      {hit.createdAt ? <small>{fmtTime(hit.createdAt)}</small> : null}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" className="ghost-button" onClick={() => setSearchOpen(false)}>关闭</button>
        </Sheet>
      ) : null}

      {clearConfirm ? (
        <Sheet onClose={() => setClearConfirm(false)} title={<>清空聊天记录？</>} closeOnMask={false} closeDisabled={clearing}>
            <p className="sheet__hint">与这位朋友的对话会被删除，朋友人设与记忆保留。上下文占用随之归零。</p>
            <div className="form-actions form-actions--column">
              <button type="button" className="danger-button" data-testid="chat-clear-confirm" disabled={clearing}
                onClick={() => void clearChat()}>{clearing ? "清空中…" : "确认清空"}</button>
              <button type="button" className="ghost-button" disabled={clearing} onClick={() => setClearConfirm(false)}>取消</button>
            </div>
        </Sheet>
      ) : null}

      {bindGuide ? (
        <Sheet onClose={() => setBindGuide(false)} testId="chat-bind-guide" title={<>尚未绑定模型</>}>
            <p className="form-error">这位朋友还没有绑定模型服务，绑定后才能发送消息。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setBindGuide(false)}>
                稍后
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="chat-bind-guide-go"
                onClick={() => {
                  setBindGuide(false);
                  navigate(`/friend/${friendId}`);
                }}
              >
                去绑定
              </button>
            </div>
        </Sheet>
      ) : null}
      {toast ? (
        <div className="toast" role="status" data-testid="chat-toast">
          {toast}
        </div>
      ) : null}
    </div>
  );
}

export default ChatPage;