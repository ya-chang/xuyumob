import { Sheet } from "../components/Sheet";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import {
  api,
  appApi,
  chatApi,
  inQuietHours,
  onChatEvent,
  playNotifySound,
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
import { takeChatAnchor } from "../lib/nav-hint";
import { chatBgCssAsync, onChatBgChanged } from "../lib/theme";
import { displayName } from "../lib/display";
import { PluginSlot } from "../components/PluginSlot";
import {
  isResting,
  isScheduleOn,
  restReplyMode,
  setRestReplyMode,
  setScheduleOn,
  type RestReplyMode,
} from "../lib/presence";
import { STICKERS } from "../lib/stickers";
import { fmtTime, renderRich } from "../lib/chat-format";

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function speak(text: string, rate = 1): boolean {
  try {
    const synth = (globalThis as unknown as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
    if (!synth) return false;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "zh-CN";
    u.rate = Math.min(2, Math.max(0.5, rate));
    synth.speak(u);
    return true;
  } catch {
    return false;
  }
}

/** P14（M4 审计① P1）：聊天页真实消费的偏好（开关改变行为，不再是摆设）。 */
export interface ChatPrefs {
  enterSend: boolean;
  splitPace: "fast" | "normal" | "slow";
  showContextBar: boolean;
  ttsRate: number;
  notifyEnabled: boolean;
  notifySound: boolean;
  quietStart: string;
  quietEnd: string;
}

export const DEFAULT_CHAT_PREFS: ChatPrefs = {
  enterSend: true,
  splitPace: "normal",
  showContextBar: false, // M5：上下文预算横幅默认关（P14 可开）
  ttsRate: 1,
  notifyEnabled: true,
  notifySound: true,
  quietStart: "22:00",
  quietEnd: "08:00",
};

/** 分条呈现间隔（ms）：P14「分条回复节奏」消费点。 */
export function splitRevealDelay(pace: ChatPrefs["splitPace"]): number {
  return pace === "fast" ? 120 : pace === "slow" ? 600 : 300;
}

/** 气泡内引用块数据。后端 meta 目前只落 quote 文本（无 id/作者/删除标记），
 *  id/role/deleted 为前端乐观气泡与未来后端字段的兼容位；缺失时按文本匹配原消息。 */
interface BubbleQuote {
  text: string;
  id: string | null;
  role: string | null;
  deleted: boolean;
}

interface Bubble {
  row: ChatMessageRow;
  chunks: string[];
  thinking: string | null;
  quote: BubbleQuote | null;
  friendAvatar?: string | null;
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
  return { row, chunks: [row.content], thinking, quote };
}

/** 拍一拍后缀（前端状态：localStorage per friend，未入库、不进备份）。 */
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

function MessageBubble({
  bubble,
  showThinking,
  isGroupLast,
  timeShown,
  quoteView,
  onLongPress,
  onRetry,
  onAvatarDetail,
  onPat,
  onQuoteClick,
}: {
  bubble: Bubble;
  showThinking: boolean;
  isGroupLast: boolean;
  timeShown: boolean;
  quoteView: QuoteView | null;
  onLongPress: (row: ChatMessageRow) => void;
  onRetry: (row: ChatMessageRow) => void;
  onAvatarDetail: () => void;
  onPat: () => void;
  onQuoteClick: (bubble: Bubble) => void;
}): ReactElement {
  const { row } = bubble;
  const mine = row.role === "user";
  const [thinkOpen, setThinkOpen] = useState(false);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  return (
    <div
      className={`msg-row ${mine ? "msg-row--mine" : "msg-row--friend"}`}
      data-testid={`msg-${row.id}`}
      onPointerDown={() => {
        pressTimer.current = setTimeout(() => onLongPress(row), 500);
      }}
      onPointerUp={() => {
        if (pressTimer.current) clearTimeout(pressTimer.current);
      }}
      onPointerLeave={() => {
        if (pressTimer.current) clearTimeout(pressTimer.current);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onLongPress(row);
      }}
    >
      {!mine ? (
        <button
          type="button"
          className="msg-avatar-btn"
          data-testid={`msg-avatar-${row.id}`}
          aria-label="朋友头像：单击看详情，双击拍一拍"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onAvatarClick}
        >
          {bubble.friendAvatar ? (
            <img src={bubble.friendAvatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
          ) : (
            <span className="msg-avatar msg-avatar--placeholder" aria-hidden="true">
              <Icon name="user" size={16} />
            </span>
          )}
        </button>
      ) : null}
      <div className="msg-bubble-wrap">
        {quoteView?.kind === "tombstone" ? (
          <div
            className="msg-quote msg-quote--tombstone"
            data-testid={`msg-quote-${row.id}`}
            aria-disabled="true"
          >
            原消息已删除
          </div>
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
        ) : null}
        {bubble.thinking && showThinking ? (
          <div className="msg-thinking" data-testid={`thinking-${row.id}`}>
            <button
              type="button"
              className="msg-thinking__toggle"
              onClick={() => setThinkOpen((v) => !v)}
            >
              <Icon name={thinkOpen ? "chevron-down" : "chevron-right"} size={14} />
              思考过程
            </button>
            {thinkOpen ? <p className="msg-thinking__body">{bubble.thinking}</p> : null}
          </div>
        ) : null}
        {row.contentType === "emoji" ? (
          <div
            className={`msg-bubble msg-bubble--emoji ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
            data-testid={`emoji-${row.id}`}
          >
            <img src={row.content} alt="[表情]" onError={hideBrokenImg} />
          </div>
        ) : (
          bubble.chunks.map((chunk, ci) => (
            <div
              className={`msg-bubble ${mine ? "msg-bubble--mine" : "msg-bubble--friend"}`}
              key={ci}
            >
              {renderRich(chunk)}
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
          {!mine && isGroupLast && row.usageTotal == null && row.usageSource == null && row.status === "done" ? (
            <span className="msg-usage-missing">服务商未返回用量</span>
          ) : null}
          {/* M5 修复轮 P1-14：真实解析的缓存命中量展示（服务商未返回则不显示，不估算） */}
          {!mine && isGroupLast && cachedOf(row.meta) != null ? (
            <span className="msg-usage-cached">缓存命中 {cachedOf(row.meta)} Token</span>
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
}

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
  if (!metaJson) return "";
  try {
    const meta = JSON.parse(metaJson) as { errorKind?: string; errorDetail?: string };
    if (meta.errorDetail) return meta.errorDetail;
    switch (meta.errorKind) {
      case "timeout":
        return "超时，请重试或检查网络";
      case "network":
        return "网络中断，请重试";
      case "auth":
        return "鉴权失败，请检查 API Key";
      case "quota":
        return "额度不足，请检查服务商余额";
      default:
        return "生成失败，请重试";
    }
  } catch {
    return "";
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
  const [quote, setQuote] = useState<string | null>(null);
  // M8：引用携带消息 id，引用条点击跳转原消息并高亮（持久化 draftQuote 仍只有文本，id 为会话内状态）
  const [quoteId, setQuoteId] = useState<string | null>(null);
  const [quoteRole, setQuoteRole] = useState<string | null>(null);
  // M8：拍一拍系统行（Demo 规格栏；本地展示，不入库——后端无 pat 消息类型）
  const [patLines, setPatLines] = useState<string[]>([]);
  // 作息总开关 / 休息时回复 / 拍一拍后缀：前端状态（localStorage per friend，未入库）
  const [scheduleOn, setScheduleOnState] = useState<boolean>(() => isScheduleOn(friendId));
  const [restMode, setRestModeState] = useState<RestReplyMode>(() => restReplyMode(friendId));
  const [patSuffix, setPatSuffixState] = useState<string>(() => readPatSuffix(friendId));
  // 状态点随时间走：每分钟刷新一次「现在」，跨时段边界自动变色
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const [panel, setPanel] = useState<"none" | "emoji" | "attach">("none");
  // M8：表情面板 Tab（默认表情 / 已装表情包）
  const [emojiTab, setEmojiTab] = useState<string>("default");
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
  const [moreMenu, setMoreMenu] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  // 审计⑫：未绑模型引导跳转绑定页（非仅 toast）
  const [bindGuide, setBindGuide] = useState(false);
  const [showThinkingOn, setShowThinkingOn] = useState(true);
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
    // 切朋友重读前端状态（作息总开关/休息时回复/拍一拍后缀均 per friend）
    setScheduleOnState(isScheduleOn(friendId));
    setRestModeState(restReplyMode(friendId));
    setPatSuffixState(readPatSuffix(friendId));
    setNow(new Date());
  }, [friendId]);

  const showToast = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => setToast(null), 2200);
  }, []);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubbles.length]);

  /** 滚动定位到某条已渲染消息并高亮闪烁（.msg-anchored，约 1.6s），焦点同步落过去。 */
  const jumpToMessage = useCallback((id: string): boolean => {
    const el = document.querySelector(`[data-testid="msg-${id}"]`) as HTMLElement | null;
    if (!el) return false;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    el.classList.add("msg-anchored");
    setTimeout(() => el.classList.remove("msg-anchored"), 1700);
    el.tabIndex = -1;
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    return true;
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    } else {
      el.scrollTop = el.scrollHeight; // jsdom 等无滚动实现的环境
    }
    setNearBottom(true);
    nearBottomRef.current = true;
  }, []);

  const load = useCallback(async () => {
    // M5 修复轮 P1-34：load 代次校验——切会话后旧请求返回不得覆盖新会话（串话）；
    // busy 以后端 generating 为权威（丢 finished 事件不卡死）；切换即清待发草稿定时器。
    const seq = ++loadSeqRef.current;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    const view = await chatApi.init(friendId);
    if (seq !== loadSeqRef.current) return;
    setInit(view);
    setShowThinkingOn(view.showThinking);
    const rows = await chatApi.messages(friendId, 100);
    if (seq !== loadSeqRef.current) return;
    setBubbles(rows.map(toBubble));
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
  }, [friendId]);

  useEffect(() => {
    void load().catch(() => showToast("加载失败，请重试"));
  }, [load, showToast]);

  // P14（M4 审计① P1）：读取聊天偏好，回车/分条/上下文条/语速/通知全部真实消费。
  useEffect(() => {
    void (async () => {
      try {
        const g = async (key: string, def: string) => (await api.settingGet(key).catch(() => null)) ?? def;
        const [enterSend, splitPace, showContextBar, ttsRate, notifyEnabled, notifySound, quietStart, quietEnd] =
          await Promise.all([
            g(SETTING_KEYS.enterSend, "1"),
            g(SETTING_KEYS.splitPace, "normal"),
            g(SETTING_KEYS.showContextBar, "0"), // M5：上下文预算横幅默认关
            g(SETTING_KEYS.ttsRate, "1"),
            g(SETTING_KEYS.notifyEnabled, "1"),
            g(SETTING_KEYS.notifySound, "1"),
            g(SETTING_KEYS.notifyQuietStart, "22:00"),
            g(SETTING_KEYS.notifyQuietEnd, "08:00"),
          ]);
        setPrefs({
          enterSend: enterSend === "1" || enterSend === "true",
          splitPace: splitPace === "fast" || splitPace === "slow" ? splitPace : "normal",
          showContextBar: showContextBar === "1" || showContextBar === "true",
          ttsRate: Number(ttsRate) || 1,
          notifyEnabled: notifyEnabled === "1" || notifyEnabled === "true",
          notifySound: notifySound === "1" || notifySound === "true",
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
      } catch {
        // 插件读取失败不阻塞聊天
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
        setStreamReasoning((prev) => prev + e.reasoning);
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
      if (e.status === "done" && p.notifyEnabled && !inQuietHours(new Date(), p.quietStart, p.quietEnd)) {
        const last = [...e.rows].reverse().find((r) => r.role === "assistant");
        const preview = (last?.content ?? "回复完成").slice(0, 40);
        if (p.notifySound) void playNotifySound();
        void appApi
          .notifyPost(
            `${displayName({
              name: initRef.current?.name,
              remark: (initRef.current as { remark?: string | null } | null)?.remark ?? null,
            })} 回复了你`,
            preview,
          )
          .catch(() => undefined);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const setInputPersist = (text: string) => {
    setInput(text);
    persistDraft(text, quote);
  };

  // ---- 滚动（审计⑨：只在近底时自动滚动） ----
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 100;
    setNearBottom(near);
    nearBottomRef.current = near;
  };

  useEffect(() => {
    if (nearBottom && (streamBubbles.length > 0 || busy)) scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamBubbles, busy]);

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

  /** 休息中发送的前端语义（不伪造后端行为：后端不知道作息开关/子设置）：
   *  offline = 前端拦截不发送并提示；sleepy/normal = 照常发送（sleepy 仅多一条提示）。
   *  返回 true 表示已拦截。 */
  const restSendBlocked = (): boolean => {
    if (!init) return false;
    const restingNow = isResting(friendId, { wakeStart: init.wakeStart, wakeEnd: init.wakeEnd });
    if (!restingNow) return false;
    const mode = restReplyMode(friendId);
    if (mode === "offline") {
      showToast("对方休息中，消息未发送，等在线后再发");
      return true;
    }
    if (mode === "sleepy") showToast("对方休息中，已发送（困倦简短）");
    return false;
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!guardBound()) return;
    if (restSendBlocked()) return; // 输入保留，不清空草稿
    const quoteText = quote;
    const quoteTargetId = quoteId;
    const quoteTargetRole = quoteRole;
    setBusy(true);
    setInput("");
    setQuote(null);
    setQuoteId(null);
    setQuoteRole(null);
    setPanel("none");
    // 审计⑤（M3）：发送时取消待发防抖定时器，防旧草稿把输入框「复活」。
    if (draftTimer.current) clearTimeout(draftTimer.current);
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
      await chatApi.send(friendId, text, quoteText ?? undefined);
      void socialApi.conversationSetDraft(friendId, null, null).catch(() => undefined);
    } catch (e) {
      // M5 修复轮 P1-34：失败回滚乐观气泡（旧：留幻影用户气泡）。
      const oid = optimisticIdRef.current;
      optimisticIdRef.current = null;
      if (oid) setBubbles((prev) => prev.filter((b) => b.row.id !== oid));
      // 失败恢复草稿与引用（审计⑧）
      setBusy(false);
      setInput(text);
      setQuote(quoteText);
      setQuoteId(quoteTargetId);
      setQuoteRole(quoteTargetRole);
      persistDraft(text, quoteText);
      showToast(String(e));
    }
  };

  const retry = async (row: ChatMessageRow) => {
    // M5 修复轮 P0-4：生成中禁止重试（后端另有原子占位守卫，双守卫）。
    if (busy) return;
    if (!guardBound()) return;
    if (!row.replyGroupId) return;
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
    try {
      await chatApi.stop(friendId);
    } catch (e) {
      showToast(String(e));
    }
  };

  const compressNow = async () => {
    if (!guardBound()) return;
    if (compressing) return; // 防连点（审计⑩）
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
  const loadOlder = async (): Promise<ChatMessageRow[]> => {
    const first = bubbles[0]?.row;
    if (!first || loadingOlderRef.current) return [];
    loadingOlderRef.current = true;
    try {
      // M5 修复轮 P1-34：复合游标翻页——旧 createdAt-1 同毫秒消息被跳过。
      const rows = await chatApi.messages(friendId, 50, first.createdAt, first.rowId);
      if (rows.length === 0) {
        setHasMore(false);
        return [];
      }
      setHasMore(rows.length >= 50);
      setBubbles((prev) => [...rows.map(toBubble), ...prev]);
      return rows;
    } catch {
      showToast("加载更早消息失败，请重试");
      return [];
    } finally {
      loadingOlderRef.current = false;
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
    const target = findQuoteTarget(bubbles, selfId, quoteText, quoteTargetId);
    if (target && jumpToMessage(target.id)) return;
    if (!hasMore) {
      showToast("原消息不在已加载范围内");
      return;
    }
    const older = await loadOlder();
    const retry = findQuoteTarget(
      [...older.map(toBubble), ...bubbles],
      selfId,
      quoteText,
      quoteTargetId,
    );
    if (!retry) {
      showToast("原消息不在已加载范围内");
      return;
    }
    // 等更早一页渲染后再定位
    setTimeout(() => {
      if (!jumpToMessage(retry.id)) showToast("原消息不在已加载范围内");
    }, 60);
  };

  // ---- 上下文条口径（审计⑦ M3：占用 = 上一轮真实 usage 输入 Token，T5B 不做本地估算） ----
  // 取最后一组回复组末 assistant 行的 usageInput（后端把 usage 记在组末行）。
  // 首轮无数据时显示「发送后显示」；窗口取朋友绑定 contextWindow，未知只显示占用并标注。
  const contextEstimate = useMemo(() => {
    let used: number | null = null;
    for (let i = bubbles.length - 1; i >= 0; i--) {
      const row = bubbles[i].row;
      if (row.role === "assistant" && row.usageInput != null) {
        used = row.usageInput;
        break;
      }
    }
    return {
      used,
      window: init?.contextWindow ?? null,
    };
  }, [bubbles, init]);

  if (!init) {
    return (
      <div className="page" data-testid="page-chat">
        <div className="state-card">加载中…</div>
      </div>
    );
  }

  // 显示名备注优先（网名是 init.name，备注若后端返回则走 remark）
  const friendDisplay = displayName({
    name: init.name,
    remark: (init as { remark?: string | null }).remark ?? null,
  });
  // 状态只用点：休息中灰点，其余绿点（关作息恒绿，isResting 恒 false）
  const resting = isResting(friendId, { wakeStart: init.wakeStart, wakeEnd: init.wakeEnd }, now);

  return (
    <div className="page chat-page" data-testid="page-chat">
      {/* 顶栏（定版 Demo）：只留返回 / 显示名+紧贴名字的状态点 / 三点；
          无头像、无状态文字、无模型名（模型在聊天设置看）。点名字进朋友详情。 */}
      <header className="chat-topbar">
        <button type="button" className="icon-button" aria-label="返回" onClick={() => goBack("messages")}>
          <Icon name="chevron-left" size={24} />
        </button>
        <button
          type="button"
          className="chat-topbar__friend"
          aria-label={`${friendDisplay}，查看朋友详情`}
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
          aria-label="更多"
          onClick={() => setMoreMenu(true)}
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
          <button type="button" className="chat-load-more" onClick={() => void loadOlder()}>
            加载更早消息
          </button>
        ) : null}
        {/* UI 重做轮 M6U-B：空会话开场白（人设开场白优先，否则引导语） */}
        {!hasMore && bubbles.length === 0 && streamBubbles.length === 0 && !busy ? (
          <div className="chat-empty" data-testid="chat-empty-greeting">
            {init.greeting ? (
              <div className="chat-empty__greeting">{init.greeting}</div>
            ) : (
              <p className="chat-empty__hint">和 {friendDisplay} 打个招呼吧</p>
            )}
          </div>
        ) : null}
        {bubbles.map((b, i) => {
          const prev = bubbles[i - 1];
          const showTime = !prev || b.row.createdAt - prev.row.createdAt > 5 * 60 * 1000;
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
            <div key={b.row.id}>
              {showTime ? (
                <div className="chat-time-divider">{fmtTime(b.row.createdAt)}</div>
              ) : null}
              <MessageBubble
                bubble={{ ...b, friendAvatar: init.avatar }}
                showThinking={showThinkingOn}
                isGroupLast={isGroupLast(bubbles, i)}
                timeShown={showTime}
                quoteView={quoteView}
                onLongPress={(row) => setMenuFor(row)}
                onRetry={(row) => void retry(row)}
                onAvatarDetail={() => navigate(`/friend/${friendId}`)}
                onPat={() => {
                  // 拍一拍系统行（本地展示，不入库）；显示名备注优先 + 自定义后缀
                  setPatLines((prev) => [...prev.slice(-2), `你拍了拍${friendDisplay}${patSuffix}`]);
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
        {streamReasoning ? (
          <div className="msg-thinking msg-thinking--streaming" aria-live="polite" role="status">
            <p className="msg-thinking__body">思考中…{streamReasoning.slice(-80)}</p>
          </div>
        ) : null}
        {streamBubbles.length > 0 ? (
          <div className="msg-row msg-row--friend" data-testid="stream-bubble" aria-live="polite" role="status">
            {init.avatar ? (
              <img src={init.avatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
            ) : (
              <span className="msg-avatar msg-avatar--placeholder" aria-hidden="true">
                <Icon name="user" size={16} />
              </span>
            )}
            <div className="msg-bubble-wrap">
              {streamBubbles
                .slice(0, Math.min(revealCount + 1, streamBubbles.length))
                .map((chunk, ci) => (
                  <div className="msg-bubble msg-bubble--friend" key={ci}>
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
        {busy && streamBubbles.length === 0 && !streamReasoning ? (
          <div className="msg-row msg-row--friend" data-testid="chat-typing" aria-live="polite" role="status">
            {init.avatar ? (
              <img src={init.avatar} alt="" className="msg-avatar" onError={hideBrokenImg} />
            ) : (
              <span className="msg-avatar msg-avatar--placeholder" aria-hidden="true">
                <Icon name="user" size={16} />
              </span>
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
          <Icon name="chevron-down" size={18} /> 回到底部
        </button>
      ) : null}

      {quote ? (
        <button
          type="button"
          className="chat-quote"
          data-testid="chat-quote-bar"
          onClick={() => void jumpToQuote(null, quote, quoteId)}
        >
          <Icon name="message-circle" size={14} />
          <span className="chat-quote__text">{quote.slice(0, 60)}</span>
          <span
            role="button"
            tabIndex={0}
            aria-label="取消引用"
            className="icon-button icon-button--sm"
            onClick={(e) => {
              e.stopPropagation();
              setQuote(null);
              setQuoteId(null);
              setQuoteRole(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.stopPropagation();
                setQuote(null);
                setQuoteId(null);
                setQuoteRole(null);
              }
            }}
          >
            <Icon name="x" size={16} />
          </span>
        </button>
      ) : null}

      {/* P11 提示词包 chips：点击插入输入框；范围明示（全局 / 仅本朋友） */}
      {packPrompts.length > 0 ? (
        <div className="prompt-chips" data-testid="chat-prompt-chips">
          {packPrompts.map((c, i) => (
            <button
              type="button"
              key={`${c.packName}-${c.label}-${i}`}
              className="prompt-chips__item"
              data-testid={`prompt-chip-${i}`}
              title={`${c.packName} · ${c.scope === "global" ? "全局" : "仅本朋友"}（点击插入）`}
              onClick={() => {
                // M5 修复轮 P1-16：chips 一次性插入——同一条文本已在输入框时不重复堆叠。
                if (input.includes(c.text)) return;
                setInputPersist(input + c.text);
              }}
            >
              <Icon name="zap" size={12} />
              {c.label}
              <span className="prompt-chips__scope">{c.scope === "global" ? "全局" : "本朋友"}</span>
            </button>
          ))}
        </div>
      ) : null}

      {/* UI 重做轮 M6U-B：未绑模型引导可达（常驻提示 + 去绑定按钮） */}
      {!init.bound ? (
        <div className="chat-unbound-bar" data-testid="chat-unbound-bar">
          <span className="chat-unbound-bar__text">尚未绑定模型，绑定后即可发送消息</span>
          <button
            type="button"
            className="ghost-button ghost-button--sm"
            data-testid="chat-unbound-bind"
            onClick={() => setBindGuide(true)}
          >
            去绑定
          </button>
        </div>
      ) : null}

      {/* 上下文条（06 Demo 规格栏：常驻输入框上方，一行明示 朋友 · 模型 · Token · 占比；
          审计⑦ M3 口径不变：占用=上一轮真实 usage 输入 Token，70% 黄 90% 红） */}
      <button
        type="button"
        className="chat-ctxbar"
        onClick={() => setUsageOpen(true)}
        data-testid="chat-context-bar"
      >
        <span className="chat-ctxbar__text">
          {friendDisplay} · {init.model ?? "未绑模型"} ·{" "}
          {contextEstimate.used == null ? (
            "上下文占用：发送后显示（按服务商真实用量）"
          ) : (
            <>
              上一轮{" "}
              <span
                className={
                  contextEstimate.window
                    ? contextEstimate.used / contextEstimate.window >= 0.9
                      ? "chat-ctxbar__level chat-ctxbar__level--danger"
                      : contextEstimate.used / contextEstimate.window >= 0.7
                        ? "chat-ctxbar__level chat-ctxbar__level--warn"
                        : "chat-ctxbar__level"
                    : "chat-ctxbar__level"
                }
              >
                {contextEstimate.used} Token
              </span>
              {contextEstimate.window
                ? ` / 窗口 ${contextEstimate.window}（${Math.min(
                    100,
                    Math.round((contextEstimate.used / contextEstimate.window) * 100),
                  )}%）`
                : " / 窗口未知"}
              {init.promptPackTokens > 0 ? ` · 含提示词包 ${init.promptPackTokens}` : ""} · 点看明细
            </>
          )}
        </span>
        {/* 细进度条：70% 黄 90% 红（同文案口径） */}
        {contextEstimate.used != null && contextEstimate.window ? (
          <span
            className="chat-ctxbar__track"
            role="progressbar"
            aria-label="上下文占用"
            aria-valuemin={0}
            aria-valuemax={contextEstimate.window}
            aria-valuenow={Math.min(contextEstimate.used, contextEstimate.window)}
          >
            <span
              className={`chat-ctxbar__fill ${
                contextEstimate.used / contextEstimate.window >= 0.9
                  ? "chat-ctxbar__fill--danger"
                  : contextEstimate.used / contextEstimate.window >= 0.7
                    ? "chat-ctxbar__fill--warn"
                    : ""
              }`}
              style={{ width: `${Math.min(100, Math.round((contextEstimate.used / contextEstimate.window) * 100))}%` }}
            />
          </span>
        ) : null}
      </button>

      {/* 输入栏（审计⑩：附件按钮常驻 + 表情 + 朗读入口在消息菜单） */}
      <div className="chat-inputbar">
        <button
          type="button"
          className="icon-button"
          aria-label="附件"
          data-testid="chat-attach"
          onClick={() => setPanel((p) => (p === "attach" ? "none" : "attach"))}
        >
          <Icon name="plus" size={24} />
        </button>
        {/* 插件宿主：附件区扩展位（无插件时不占位） */}
        <PluginSlot id="chat.attach" />
        <textarea
          className="chat-input"
          rows={1}
          placeholder={init.bound ? "发消息…" : "未绑定模型"}
          value={input}
          disabled={!init.bound}
          onChange={(e) => setInputPersist(e.target.value)}
          data-testid="chat-input"
          onKeyDown={(e) => {
            // P14（M4 审计① P1）：「回车发送」开关真实消费（关闭则回车换行）。
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && prefs.enterSend) {
              e.preventDefault();
              if (input.trim() && init.bound && !busy) void send();
            }
          }}
        />
        <button
          type="button"
          className="icon-button"
          aria-label="表情"
          data-testid="chat-emoji"
          onClick={() => setPanel((p) => (p === "emoji" ? "none" : "emoji"))}
        >
          <Icon name="smile" size={22} />
        </button>
        {/* 插件宿主：表情区扩展位（无插件时不占位） */}
        <PluginSlot id="chat.emoji" />
        {busy ? (
          <button
            type="button"
            className="send-button send-button--stop"
            onClick={() => void stopGen()}
            data-testid="chat-stop"
          >
            停止
          </button>
        ) : (
          <button
            type="button"
            className="send-button"
            disabled={!input.trim() || !init.bound}
            onClick={() => void send()}
            data-testid="chat-send"
          >
            发送
          </button>
        )}
      </div>

      {panel === "emoji" ? (
        <div className="chat-emoji-panel" data-testid="emoji-panel">
          {/* M8：表情面板 Tab（Demo：默认表情 / 已装表情包分组） */}
          <div className="chat-emoji-panel__tabs" role="tablist" aria-label="表情分组">
            <button
              type="button"
              role="tab"
              aria-selected={emojiTab === "default"}
              className={`chat-emoji-panel__tab${emojiTab === "default" ? " chat-emoji-panel__tab--active" : ""}`}
              data-testid="emoji-tab-default"
              onClick={() => setEmojiTab("default")}
            >
              默认表情
            </button>
            {packEmojis.map((pack) => (
              <button
                type="button"
                key={pack.packName}
                role="tab"
                aria-selected={emojiTab === pack.packName}
                className={`chat-emoji-panel__tab${emojiTab === pack.packName ? " chat-emoji-panel__tab--active" : ""}`}
                data-testid={`emoji-tab-${pack.packName}`}
                onClick={() => setEmojiTab(pack.packName)}
              >
                {pack.packName}
              </button>
            ))}
          </div>
          {/* M7 表情包（用户素材「表情.zip」60 个 GIF）：点击把对应 Unicode 字符插入输入框 */}
          {emojiTab === "default" ? (
            <div className="chat-emoji-panel__grid" data-testid="emoji-grid-default">
              {STICKERS.map((s) => (
                <button
                  type="button"
                  key={s.char}
                  className="chat-emoji-panel__item"
                  aria-label={`插入表情 ${s.name}`}
                  onClick={() => setInputPersist(input + s.char)}
                >
                  <img src={s.url} alt="" width={32} height={32} loading="lazy" decoding="async" onError={hideBrokenImg} />
                </button>
              ))}
            </div>
          ) : null}
          {/* P11 表情包（安装后在此真实可用）：点击直接发送为表情消息 */}
          {packEmojis
            .filter((pack) => emojiTab === pack.packName)
            .map((pack) => (
              <div className="chat-emoji-pack" key={pack.packName} data-testid={`emoji-pack-${pack.packName}`}>
                <div className="chat-emoji-pack__grid">
                  {pack.items.map(([name, dataUrl]) => (
                    <button
                      type="button"
                      key={name}
                      className="chat-emoji-pack__item"
                      aria-label={`发送表情 ${name}`}
                      onClick={async () => {
                        // 与文本发送同一前端语义：休息中 offline 拦截不发送
                        if (restSendBlocked()) return;
                        try {
                          await pluginApi.sendEmoji(friendId, dataUrl);
                          await load();
                          scrollToBottom(true);
                        } catch (e) {
                          showToast(String(e));
                        }
                      }}
                    >
                      <img src={dataUrl} alt={name} onError={hideBrokenImg} />
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </div>
      ) : null}

      {panel === "attach" ? (
        <div className="chat-attach-panel" data-testid="attach-panel">
          <button type="button" className="chat-attach-panel__item" disabled data-testid="attach-image-disabled">
            <Icon name="image" size={22} />
            图片（暂未开放）
          </button>
        </div>
      ) : null}

      {moreMenu ? (
        <Sheet onClose={() => setMoreMenu(false)} title={<>{friendDisplay}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="chat-menu-detail"
                onClick={() => {
                  setMoreMenu(false);
                  navigate(`/friend/${friendId}`);
                }}
              >
                朋友详情
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="chat-menu-settings"
                onClick={() => {
                  setMoreMenu(false);
                  setSettingsOpen(true);
                }}
              >
                聊天设置
              </button>
              <button type="button" className="ghost-button" onClick={() => setMoreMenu(false)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {menuFor ? (
        <Sheet onClose={() => setMenuFor(null)} title={<>消息操作</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-quote"
                onClick={() => {
                  setQuote(menuFor.content.slice(0, 60));
                  setQuoteId(menuFor.id);
                  setQuoteRole(menuFor.role);
                  persistDraft(input, menuFor.content.slice(0, 60));
                  setMenuFor(null);
                }}
              >
                引用
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-copy"
                onClick={() => {
                  void navigator.clipboard?.writeText(menuFor.content).catch(() => undefined);
                  showToast("已复制");
                  setMenuFor(null);
                }}
              >
                复制
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="msg-action-speak"
                onClick={() => {
                  if (!speak(menuFor.content, prefs.ttsRate)) showToast("当前设备不支持朗读");
                  setMenuFor(null);
                }}
              >
                朗读
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="msg-action-delete"
                onClick={() => {
                  const id = menuFor.id;
                  setMenuFor(null);
                  void chatApi
                    .deleteMessage(friendId, id)
                    .then(() => load())
                    .catch(() => showToast("删除失败"));
                }}
              >
                删除
              </button>
              {/* 插件宿主：消息操作扩展位（无插件时不占位） */}
              <PluginSlot id="message.actions" />
              <button type="button" className="ghost-button" onClick={() => setMenuFor(null)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {settingsOpen ? (
        <Sheet onClose={() => setSettingsOpen(false)} title={<>聊天设置</>}>
            <p className="sheet__hint">
              模型：{init.model ?? "未绑定"}（上下文窗口{" "}
              {init.contextWindow ?? "未知"}）
            </p>
            {/* 作息总开关（前端状态，未入库）：关=没有作息，恒绿点随时聊；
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
              <input
                type="checkbox"
                data-testid="chat-schedule-toggle"
                checked={scheduleOn}
                onChange={(e) => {
                  const on = e.target.checked;
                  setScheduleOn(friendId, on);
                  setScheduleOnState(on);
                  setNow(new Date()); // 状态点立即生效
                }}
              />
            </label>
            {scheduleOn ? (
              <fieldset className="chat-rest-modes" data-testid="chat-rest-modes">
                <legend className="chat-setting__lab">休息时回复</legend>
                {(
                  [
                    ["normal", "正常回复", "休息时段照常发送"],
                    ["sleepy", "困倦简短", "照常发送，发送时提示"],
                    ["offline", "不回，等在线", "前端拦截不发送，不耗 Token"],
                  ] as Array<[RestReplyMode, string, string]>
                ).map(([mode, label, sub]) => (
                  <label className="chat-rest-modes__row" key={mode}>
                    <input
                      type="radio"
                      name="chat-rest-mode"
                      data-testid={`chat-rest-mode-${mode}`}
                      checked={restMode === mode}
                      onChange={() => {
                        setRestReplyMode(friendId, mode);
                        setRestModeState(mode);
                      }}
                    />
                    <span>
                      {label}
                      <small className="chat-setting__sub">{sub}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}
            {/* 拍一拍后缀（前端状态，未入库）：双击气泡旁头像触发，单击头像进详情 */}
            <div className="chat-pat-row">
              <label className="chat-setting__lab" htmlFor="chat-pat-suffix">
                拍一拍后缀
                <small className="chat-setting__sub">
                  双击头像拍一拍，预览：你拍了拍{friendDisplay}
                  {patSuffix}（留空只显示名字）
                </small>
              </label>
              <input
                id="chat-pat-suffix"
                className="text-input chat-pat-row__input"
                data-testid="chat-pat-suffix"
                value={patSuffix}
                maxLength={12}
                autoComplete="off"
                placeholder="的肩膀"
                onChange={(e) => {
                  setPatSuffixState(e.target.value);
                  writePatSuffix(friendId, e.target.value);
                }}
              />
            </div>
            {/* 审计⑧（M3）：思考过程展示开关，与 P14 设置同源（chat.show_thinking） */}
            <label className="switch-row" data-testid="chat-show-thinking">
              <span>显示思考过程</span>
              <input
                type="checkbox"
                checked={showThinkingOn}
                onChange={(e) => {
                  const on = e.target.checked;
                  setShowThinkingOn(on);
                  void api.settingSet(SETTING_KEYS.showThinking, on ? "1" : "0").catch(() => undefined);
                }}
              />
            </label>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                onClick={() => {
                  setSettingsOpen(false);
                  navigate(`/friend-edit/${friendId}`);
                }}
              >
                编辑人设与模型
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={compressing}
                data-testid="chat-compress-now"
                onClick={() => void compressNow()}
              >
                {compressing ? "压缩中…" : "立即压缩上下文"}
              </button>
              {/* 插件宿主：聊天设置扩展位（无插件时不占位） */}
              <PluginSlot id="chat.settings" />
              <button type="button" className="ghost-button" onClick={() => setSettingsOpen(false)}>
                关闭
              </button>
            </div>
        </Sheet>
      ) : null}

      {usageOpen ? (
        <Sheet onClose={() => setUsageOpen(false)} title={<>Token 明细</>}>
            <ul className="usage-list" data-testid="usage-detail">
              <li>
                上次请求输入 {contextEstimate.used ?? "—"} Token
                （真实 usage 输入口径；{contextEstimate.window ? `窗口 ${contextEstimate.window}` : "窗口未知"}）
              </li>
              <li>
                上下文窗口：
                {contextEstimate.window
                  ? `${contextEstimate.window} Token`
                  : "未知（服务商未标注，不做推测）"}
              </li>
              <li>
                本对话累计：入 {init.usage.session.inputTokens} / 出{" "}
                {init.usage.session.outputTokens} / 合计 {init.usage.session.totalTokens}（
                {init.usage.session.turns} 次回复）
              </li>
              <li>
                近 7 天：合计 {init.usage.last7Days.totalTokens}；近 30 天：合计{" "}
                {init.usage.last30Days.totalTokens}
              </li>
              {/* M5 修复轮 P1-15：daily_warn_tokens（日提醒阈值）旧只存不用，现接线提示 */}
              <li>
                今日消耗：{init.usage.todayTokens} Token（日提醒阈值 {init.usage.dailyWarnTokens}）
                {init.usage.todayTokens >= init.usage.dailyWarnTokens ? (
                  <span className="msg-usage-warn">已超阈值，注意控制用量</span>
                ) : null}
              </li>
              {compressResult ? (
                <li>
                  最近压缩：整理 {compressResult.merged} 条 · 清理 {compressResult.pruned} 条 ·
                  升层 {compressResult.promoted} 条
                </li>
              ) : null}
            </ul>
            <button type="button" className="ghost-button" onClick={() => setUsageOpen(false)}>
              关闭
            </button>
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