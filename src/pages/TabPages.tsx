import { HoldConfirmButton } from "../components/HoldConfirm";
import { Sheet } from "../components/Sheet";
import { ExportScanSheet } from "../components/ExportScanSheet";
import { exportScanNeedsConfirm, type ExportScanReport } from "../lib/export-scan";
import { useToast } from "../hooks/useToast";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import {
  api,
  socialApi,
  type ConversationOverview,
  type FriendListItem,
  type GlobalStats,
  type MeProfile,
  type SearchHits,
} from "../lib/api";
import { m9Api, type MomentCommentView, type MomentReplyTo, type MomentRow, type MomentSocialView } from "../lib/api";
import { navigate, useNav, type TabKey } from "../lib/router";
import { navHint } from "../lib/nav-hint";
import { isResting } from "../lib/presence";
import { displayName } from "../lib/display";
import { formatTokens } from "../lib/num";
import { PluginSlot } from "../components/PluginSlot";
import { SETTING_KEYS } from "../lib/api";
import { hideBrokenImg } from "../lib/img-fallback";
import { Avatar, LongPressable } from "../components/Avatar";
import { MomentPreview } from "../components/MomentPreview";
import { PageSkeleton, type PageSkeletonVariant } from "../components/PageSkeleton";
import { highlightParts } from "../lib/search-highlight";

/** 批次C-30：搜索命中高亮（<mark> 分段渲染，不拼 HTML） */
function Highlight({ text, query }: { text: string; query: string }) {
  return <>{highlightParts(text, query).map((p, i) => p.hit ? <mark key={i} className="search-mark">{p.text}</mark> : <span key={i}>{p.text}</span>)}</>;
}
import {
  MomentCard,
  MomentCommentBar,
  MomentMenuSheet,
  copyMomentText,
  replyTargetOf,
} from "./MomentPages";

export { Avatar, LongPressable, avatarColor, useLongPress } from "../components/Avatar";

// 封面裁剪器懒加载：动态 Tab 在首屏包内，裁剪器只在换封面时才需要，
// 不为它拖重首屏（与 AppearancePage 共用同一 chunk）。
const ImageCropper = lazy(() =>
  import("../components/ImageCropper").then((m) => ({ default: m.ImageCropper })),
);

// ---------------------------------------------------------------------------
// 共用小组件
// ---------------------------------------------------------------------------

function fmtWhen(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return "昨天";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// ---------------------------------------------------------------------------
// Tab 首次数据骨架（1.0.14）：四 Tab 首次加载同构骨架（复用二级页
// .page-skeleton 灰块微光），数据到原位替换；模块级缓存先渲染——
// Tab 切回/重挂载直接显上次数据后台刷新，不闪白不闪骨架。
// ---------------------------------------------------------------------------
const tabDataCache: {
  messages: { conversations: ConversationOverview[]; friends: FriendListItem[] } | null;
  contacts: FriendListItem[] | null;
  moments: MomentRow[] | null;
  me: { profile: MeProfile | null; stats: GlobalStats | null } | null;
} = { messages: null, contacts: null, moments: null, me: null };

function TabSkeleton({ tab }: { tab: PageSkeletonVariant }) {
  // 同构骨架：消息=会话行、通讯录=分组朋友行、动态=条目卡、我的=资料+Token 卡；
  // 缓存先渲染时不挂骨架，首次加载靠 CSS 150ms 延迟防短闪。
  return <PageSkeleton variant={tab} testId={`tab-skeleton-${tab}`} className="tab-skeleton" />;
}

// 摘要类型文案（M3 审计⑨）：图片/语音/表情/红包/转账按 kind 占位显示，
// 生成中显示「正在输入…」，失败显示「发送失败，点击重试」。
const PREVIEW_KINDS = ["[图片]", "[语音]", "[表情]", "[红包]", "[转账]", "[文件]", "[位置]", "[卡片]"];
function previewOf(c: ConversationOverview): string {
  if (c.draft) return c.draft;
  const raw = c.lastPreview ?? "";
  if (PREVIEW_KINDS.some((k) => raw.startsWith(k))) return raw;
  if (c.lastStatus === "typing" || c.lastStatus === "generating") return "正在输入…";
  if (c.lastStatus === "failed") return "发送失败，点击重试";
  return raw || "暂无消息";
}

// 搜索命中时间（M3 审计⑨）：显示完整日期时间，便于定位。
function fmtFull(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// 左滑快捷操作（1.0.16）：触摸左滑露出置顶/免打扰/删除；置顶入口只在消息会话行
// （左滑与长按菜单同一处），通讯录/详情不再重复。标为已读只留长按菜单。
/** 只开一行注册表：任一行打开/开始左滑，先关掉其它已打开的行 */
const swipeClosers = new Set<() => void>();
function SwipeRow({
  children,
  actions,
  testId,
}: {
  children: ReactElement;
  actions: { label: string; testId: string; danger?: boolean; onClick: () => void }[];
  testId: string;
}) {
  const [dx, setDx] = useState(0);
  const [open, setOpen] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const axis = useRef<"h" | "v" | null>(null); // 方向锁定：先过 8px 的轴赢，纵滑不抢横滑
  const baseDx = useRef(0);
  const swipedUntil = useRef(0);
  const width = actions.length * 72;
  const close = () => { setOpen(false); setDx(0); };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const fn = () => closeRef.current();
    swipeClosers.add(fn);
    return () => { swipeClosers.delete(fn); };
  }, []);
  const closeOthers = () => { for (const fn of swipeClosers) if (fn !== closeRef.current) fn(); };
  const settle = () => {
    if (dx < -width / 2) { setDx(-width); setOpen(true); closeOthers(); }
    else close();
    start.current = null;
    axis.current = null;
  };

  return (
    <div className={`conv-swipe swipe-row${open ? " is-open" : ""}`} data-testid={`${testId}-swipe`}
      style={{ "--swipe-actions-w": `${width}px` } as CSSProperties}>
      <div className="conv-swipe__actions swipe-row__actions" aria-hidden={!open}>
        {actions.map((a) => (
          <button
            type="button"
            key={a.testId}
            className={`conv-swipe__action swipe-row__action pressable ${a.danger ? "conv-swipe__action--danger swipe-row__action--danger" : ""}`}
            data-testid={a.testId}
            tabIndex={open ? 0 : -1}
            onClick={() => { close(); a.onClick(); }}
          >
            {a.label}
          </button>
        ))}
      </div>
      <div
        className="conv-swipe__row swipe-row__content"
        style={{ transform: `translateX(${dx}px)` }}
        onClickCapture={(e) => {
          // 左滑后松手的那次 click 不导航；已打开时点行先关不导航
          if (Date.now() < swipedUntil.current || open) { e.preventDefault(); e.stopPropagation(); if (open) close(); }
        }}
        onTouchStart={(e) => {
          const tc = e.touches[0];
          start.current = tc ? { x: tc.clientX, y: tc.clientY } : null;
          axis.current = null;
          baseDx.current = open ? -width : 0;
        }}
        onTouchMove={(e) => {
          if (!start.current) return;
          const tc = e.touches[0];
          if (!tc) return;
          const ddx = tc.clientX - start.current.x;
          const ddy = tc.clientY - start.current.y;
          if (!axis.current) {
            if (Math.abs(ddx) < 8 && Math.abs(ddy) < 8) return;
            axis.current = Math.abs(ddx) >= Math.abs(ddy) ? "h" : "v";
            if (axis.current === "h") closeOthers();
          }
          if (axis.current !== "h") return;
          setDx(Math.min(0, Math.max(baseDx.current + ddx, -width)));
        }}
        onTouchEnd={() => {
          if (axis.current === "h") swipedUntil.current = Date.now() + 350;
          settle();
        }}
        onTouchCancel={() => { settle(); }}
      >
        {children}
      </div>
    </div>
  );
}

// P01 消息页
// ---------------------------------------------------------------------------

function MessagesTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "messages";
  const [conversations, setConversations] = useState<ConversationOverview[]>(
    () => tabDataCache.messages?.conversations ?? [],
  );
  const [friends, setFriends] = useState<FriendListItem[]>(
    () => tabDataCache.messages?.friends ?? [],
  );
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHits | null>(null);
  const [actionFor, setActionFor] = useState<ConversationOverview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ConversationOverview | null>(null);
  const [loaded, setLoaded] = useState(() => tabDataCache.messages != null);
  const [loadError, setLoadError] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // 批次C-25 删除撤销：确认后先藏行给 5 秒撤销窗，超时才真删（后端无恢复接口，
  // 延迟删除是唯一不丢数据的撤销）；再删另一条/卸载时先落盘上一条。
  const [pendingDelete, setPendingDelete] = useState<ConversationOverview | null>(null);
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushPendingDelete = (c: ConversationOverview) => {
    void socialApi.conversationDelete(c.friendId).then(reload).catch(() => setToast("删除会话没成功，再试一次"));
  };
  useEffect(() => () => {
    if (pendingTimer.current) clearTimeout(pendingTimer.current);
  }, []);
  const [toast, setToast] = useToast();
  // 未绑模型提示（定版文案）：按朋友 modelBound 实时计数，全部绑好自动消失。
  const unboundCount = friends.filter((f) => !f.modelBound).length;
  const modelHint = loaded && unboundCount > 0;
  // 100 会话分页增量加载（M3 审计⑨）
  const CONV_PAGE = 100;
  const [convLimit, setConvLimit] = useState(CONV_PAGE);

  const reload = async () => {
    try {
      const [list, fl] = await Promise.all([socialApi.conversationList(), api.friendList()]);
      tabDataCache.messages = { conversations: list, friends: fl };
      setConversations(list);
      setFriends(fl);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    if (active) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- active 变化时重拉，reload 闭包读最新状态
  }, [active]);

  useEffect(() => {
    if (!searching || !query.trim()) {
      setHits(null);
      setSearchBusy(false);
      return;
    }
    setSearchBusy(true);
    let alive = true;
    const timer = setTimeout(() => {
      const q = query.trim().toLowerCase();
      const localFriends = friends
        .filter((f) => f.name.toLowerCase().includes(q) || (f.remark ?? "").toLowerCase().includes(q))
        .map((f) => ({ friendId: f.id, friendName: f.name, avatar: f.avatar, messageId: null, snippet: "", createdAt: null }));
      void socialApi
        .searchAll(query)
        .then((remote) => {
          if (!alive) return;
          const seen = new Set(remote.friends.map((h) => h.friendId));
          setHits({ friends: [...remote.friends, ...localFriends.filter((h) => !seen.has(h.friendId))], messages: remote.messages, moments: remote.moments ?? [], truncated: remote.truncated ?? false });
        })
        .catch(() => { if (alive) setHits({ friends: localFriends, messages: [], moments: [], truncated: false }); })
        .finally(() => { if (alive) setSearchBusy(false); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, searching, friends]);

  // 空状态三情形（02 D1/D2/D3）
  const emptyState = useMemo(() => {
    if (friends.length === 0) return "new-user";
    if (conversations.length === 0) return "no-chats";
    return null;
  }, [friends.length, conversations.length]);

  const renderEmpty = () => {
    if (emptyState === "new-user") {
      return (
        <div className="state-card" data-testid="messages-empty-new">
          <div className="state-illustration" aria-hidden="true">
            <Icon name="message-circle" size={34} />
          </div>
          <p className="state-card__title">和朋友开始一段故事</p>
          <p className="state-card__hint">新建一位朋友，或导入角色卡，马上开聊</p>
          <button
            type="button"
            className="primary-button pressable"
            onClick={() => navigate("/friend-new")}
            data-testid="messages-empty-new-btn"
          >
            新建朋友
          </button>
          {/* M4 审计⑥：空状态双按钮——导入入口直达（P08 页内含角色卡导入区） */}
          <button
            type="button"
            className="ghost-button pressable"
            onClick={() => {
              navHint.friendPageTab = "import";
              navigate("/friend-new");
            }}
            data-testid="messages-empty-import-btn"
          >
            导入角色卡
          </button>
        </div>
      );
    }
    if (emptyState === "no-chats") {
      // 02 P01 空状态：有朋友没聊过 → 引导去通讯录，不把朋友列表复制到消息页。
      return (
        <div className="state-card" data-testid="messages-empty-nochat">
          <div className="state-illustration" aria-hidden="true">
            <Icon name="users" size={34} />
          </div>
          <p className="state-card__title">还没有聊天</p>
          <p className="state-card__hint">去通讯录找朋友聊聊</p>
          <button
            type="button"
            className="primary-button pressable"
            onClick={() => navigate("/contacts")}
            data-testid="messages-empty-nochat-btn"
          >
            去通讯录
          </button>
        </div>
      );
    }
    return (
      <div className="state-card" data-testid="messages-empty-paused">
        <div className="state-illustration" aria-hidden="true">
          <Icon name="moon" size={34} />
        </div>
        <p className="state-card__title">故事暂停了</p>
        <p className="state-card__hint">找朋友聊聊天吧</p>
        <button
          type="button"
          className="primary-button"
          onClick={() => navigate("/contacts")}
          data-testid="messages-empty-paused-btn"
        >
          找朋友
        </button>
      </div>
    );
  };

  return (
    <>
            <div className="page-scroll" data-testid="scroll-messages" data-scroll-key="messages">
        <PageHeader
          title="消息"
          testId="header-messages"
          right={
            <>
              <PluginSlot id="topbar.slot" />
              <button
              type="button"
              className="icon-button pressable"
              aria-label="新建朋友"
              data-testid="messages-plus"
              onClick={() => navigate("/friend-new")}
            >
              <Icon name="plus" size={22} />
              </button>
            </>
          }
        >
          <div className="search-box search-expand" role="search">
            <Icon name="search" size={16} />
            <input
              className="search-box__input"
              type="text"
              placeholder="搜索消息、朋友与动态"
              aria-label="搜索消息、朋友与动态"
              data-testid="messages-search-input"
              enterKeyHint="search"
              value={query}
              onFocus={() => setSearching(true)}
              onChange={(e) => setQuery(e.target.value)}
            />
            {searching ? (
              <button
                type="button"
                className="search-box__cancel pressable"
                onClick={() => {
                  setSearching(false);
                  setQuery("");
                  setHits(null);
                }}
              >
                取消
              </button>
            ) : null}
          </div>
          {modelHint ? (
            <div className="model-hint" data-testid="messages-model-hint">
              <span>有 {unboundCount} 位朋友尚未绑定模型，绑定后才能聊天。</span>
              <button type="button" className="model-hint__action pressable" onClick={() => navigate("/model-service")}>
                去绑定
              </button>
            </div>
          ) : null}
        </PageHeader>
        {searching ? (
          <div className="search-results stagger-in" data-testid="search-results">
            {!query.trim() ? (
              <p className="placeholder-note" data-testid="search-hint">输入关键词，搜索朋友、聊天记录与动态</p>
            ) : searchBusy && !hits ? (
              <p className="placeholder-note" role="status">搜索中…</p>
            ) : hits && hits.friends.length === 0 && hits.messages.length === 0 && hits.moments.length === 0 ? (
              <div className="state-card" data-testid="search-empty">
                <p>没有找到「{query.trim()}」</p>
                <p className="state-card__hint">{hits.truncated ? "记录太多，本次只搜了最近的一部分，可能漏掉更早的——换更具体的关键词再试" : "换个关键词，或检查网名 / 备注"}</p>
              </div>
            ) : (
              hits && (
                <>
                  {hits.truncated ? (
                    <p className="placeholder-note" role="status" data-testid="search-truncated">
                      记录太多，本次只搜了最近的一部分，结果可能不完整——换更具体的关键词再试
                    </p>
                  ) : null}
                  {hits.friends.length > 0 ? (
                    <>
                      <h3 className="search-group-title">朋友</h3>
                      {hits.friends.map((h) => (
                        <button
                          type="button"
                          className="search-hit pressable"
                          key={h.friendId}
                          data-testid={`search-friend-${h.friendId}`}
                          onClick={() => navigate(`/chat/${h.friendId}`)}
                        >
                          <Avatar src={h.avatar} name={h.friendName} />
                          <span className="search-hit__text">
                            <span className="search-hit__name">{displayName(friends.find((f) => f.id === h.friendId) ?? { name: h.friendName })}</span>
                            {friends.find((f) => f.id === h.friendId)?.signature ? (
                              <span className="search-hit__snippet">{friends.find((f) => f.id === h.friendId)?.signature}</span>
                            ) : null}
                          </span>
                        </button>
                      ))}
                    </>
                  ) : null}
                  {hits.messages.length > 0 ? (
                    <>
                      <h3 className="search-group-title">聊天记录</h3>
                      {hits.messages.map((h) => (
                        <button
                          type="button"
                          className="search-hit pressable"
                          key={h.messageId}
                          data-testid={`search-message-${h.messageId}`}
                          onClick={() => {
                            void socialApi.messageFriend(h.messageId ?? "").then((fid) => {
                              if (!fid) setToast("这条消息找不到了");
                              if (fid) {
                                // 审计⑨：点命中句定位到该消息（ChatPage 挂载时滚动+高亮）
                                navHint.chatAnchor = h.messageId ?? undefined;
                                navigate(`/chat/${fid}`);
                              }
                            }).catch(() => setToast("打开消息失败，再试一次"));
                          }}
                        >
                          <Avatar src={h.avatar} name={h.friendName} size={36} />
                          <span className="search-hit__text">
                            <span className="search-hit__name">{displayName(friends.find((f) => f.id === h.friendId) ?? { name: h.friendName })}</span>
                            <span className="search-hit__snippet"><Highlight text={h.snippet} query={query} /></span>
                            <span className="search-hit__time" data-testid={`search-message-time-${h.messageId}`}>
                              {fmtFull(h.createdAt)}
                            </span>
                          </span>
                        </button>
                      ))}
                    </>
                  ) : null}
                  {/* M9⑨：全局搜索覆盖动态（内容命中；点进动态详情） */}
                  {hits.moments.length > 0 ? (
                    <>
                      <h3 className="search-group-title">动态</h3>
                      {hits.moments.map((h, i) => (
                        <button
                          type="button"
                          className="search-hit pressable"
                          key={h.messageId ?? `moment-${i}`}
                          data-testid={`search-moment-${i}`}
                          onClick={() => navigate(`/moment/${h.messageId ?? ""}`)}
                        >
                          <Avatar src={h.avatar} name={h.friendName} size={36} />
                          <span className="search-hit__text">
                            <span className="search-hit__name">{h.friendName}</span>
                            <span className="search-hit__snippet"><Highlight text={h.snippet} query={query} /></span>
                          </span>
                        </button>
                      ))}
                    </>
                  ) : null}
                </>
              )
            )}
          </div>
        ) : (
          <>
            {!loaded && conversations.length === 0 ? (
              <TabSkeleton tab="messages" />
            ) : loaded && loadError && conversations.length === 0 ? (
              <div className="state-card" data-testid="messages-load-error">
                <p className="state-card__title">消息没加载出来</p>
                <p className="state-card__hint">本地数据读取失败，点重试再试一次</p>
                <button type="button" className="primary-button pressable" onClick={() => void reload()}>
                  重试
                </button>
              </div>
            ) : loaded && conversations.length === 0 ? (
              renderEmpty()
            ) : null}
            {conversations.length > 0 ? (
              <div className="conversation-list stagger-in" data-testid="conversation-list">
                {conversations.filter((c) => c.friendId !== pendingDelete?.friendId).slice(0, convLimit).map((c) => {
                  const resting = isResting(c.friendId, { wakeStart: c.wakeStart, wakeEnd: c.wakeEnd });
                  return (
                    <SwipeRow
                      key={c.friendId}
                      testId={`conversation-${c.friendId}`}
                      actions={[
                        {
                          label: c.pinned ? "取消置顶" : "置顶",
                          testId: `conversation-swipe-pin-${c.friendId}`,
                          onClick: () => void socialApi.conversationSetFlags(c.friendId, !c.pinned, null).then(reload).catch(() => setToast("置顶切换没成功，再试一次")),
                        },
                        {
                          label: c.muted ? "取消免打扰" : "免打扰",
                          testId: `conversation-swipe-mute-${c.friendId}`,
                          onClick: () => void socialApi.conversationSetFlags(c.friendId, null, !c.muted).then(reload).catch(() => setToast("免打扰切换没成功，再试一次")),
                        },
                        {
                          label: "删除",
                          testId: `conversation-swipe-delete-${c.friendId}`,
                          danger: true,
                          onClick: () => setConfirmDelete(c),
                        },
                      ]}
                    >
                    <LongPressable
                      key={c.friendId}
                      nested
                      className={`conversation-row pressable ${c.pinned ? "conversation-row--pinned" : ""}`}
                      testId={`conversation-${c.friendId}`}
                      onClick={() => navigate(`/chat/${c.friendId}`)}
                      onLongPress={() => setActionFor(c)}
                    >
                      {/* 批次C-28：行内含真按钮（会话操作），行本身不作 button 防嵌套；
                          主区是真按钮，aria-label 带齐预览/时间/未读不吞正文 */}
                      <button
                        type="button"
                        className="row-main pressable"
                        data-testid={`conversation-open-${c.friendId}`}
                        aria-label={`${displayName(c)}，${resting ? "休息中" : "在线"}，${previewOf(c)}${c.lastMessageAt ? `，${fmtWhen(c.lastMessageAt)}` : ""}${c.unread > 0 ? `，${c.unread} 条未读` : ""}${c.muted ? "，免打扰" : ""}${c.pinned ? "，已置顶" : ""}`}
                        onClick={(e) => { e.stopPropagation(); navigate(`/chat/${c.friendId}`); }}
                      >
                      <span className="conversation-row__avatarwrap">
                        <Avatar src={c.avatar} name={c.name} />
                        {/* 状态只用绿/灰点（定版）：关作息恒绿；无可见状态文字，无障碍名保留 */}
                        <span
                          className={`status-dot ${resting ? "" : "status-dot--ok"}`}
                          data-testid={`conv-status-${c.friendId}`}
                          role="img"
                          aria-label={resting ? "休息中" : "在线"}
                        />
                      </span>
                      <span className="conversation-row__text">
                        <span className="conversation-row__name">
                          <span className="conversation-row__name-text">{displayName(c)}</span>
                          {c.pinned ? <span className="row-tag row-tag--gray">置顶</span> : null}
                          {c.muted ? <span className="row-tag row-tag--gray">免打扰</span> : null}
                          {c.modelBound ? null : <span className="row-tag">未绑定模型</span>}
                        </span>
                        <span className="conversation-row__preview">
                          {c.draft ? <em className="draft-flag">[草稿]</em> : null}
                          <span className={c.lastStatus === "failed" ? "preview-failed" : ""}>{previewOf(c)}</span>
                        </span>
                      </span>
                      <span className="conversation-row__meta">
                        <span className="conversation-row__time">{fmtWhen(c.lastMessageAt)}</span>
                        {c.muted && c.unread > 0 ? (
                          <span className="unread-badge unread-badge--muted" data-testid={`unread-dot-${c.friendId}`} role="img" aria-label={`${c.unread} 条未读（免打扰）`}>
                            {c.unread > 99 ? "99+" : c.unread}
                          </span>
                        ) : c.unread > 0 ? (
                          <span className="unread-badge" data-testid={`unread-${c.friendId}`} role="img" aria-label={`${c.unread} 条未读`}>
                            {c.unread > 99 ? "99+" : c.unread}
                          </span>
                        ) : null}
                      </span>
                      </button>
                      <button
                        type="button"
                        className="icon-button row-more pressable"
                        aria-label={`${displayName(c)}的会话操作`}
                        data-testid={`conversation-more-${c.friendId}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionFor(c);
                        }}
                      >
                        <Icon name="more-horizontal" size={18} />
                      </button>
                    </LongPressable>
                    </SwipeRow>
                  );
                })}
                {conversations.length > convLimit ? (
                  <button
                    type="button"
                    className="ghost-button conv-loadmore pressable"
                    data-testid="conversation-loadmore"
                    onClick={() => setConvLimit((l) => l + CONV_PAGE)}
                  >
                    加载更多（还有 {conversations.length - convLimit} 个会话）
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      {actionFor ? (
        <Sheet onClose={() => setActionFor(null)} testId="conversation-action-sheet" title={<>{displayName(actionFor)}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="conversation-action-pin"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi
                    .conversationSetFlags(c.friendId, !c.pinned, null)
                    .then(reload)
                    .catch(() => setToast("置顶切换没成功，再试一次"));
                }}
              >
                <Icon name="arrow-up" size={19} />
                {actionFor.pinned ? "取消置顶" : "置顶会话"}
              </button>
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="conversation-action-mute"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi
                    .conversationSetFlags(c.friendId, null, !c.muted)
                    .then(reload)
                    .catch(() => setToast("免打扰切换没成功，再试一次"));
                }}
              >
                <Icon name="moon" size={19} />
                {actionFor.muted ? "取消免打扰" : "消息免打扰"}
              </button>
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="conversation-action-read"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi.conversationMarkRead(c.friendId).then(reload).catch(() => setToast("标为已读没成功，再试一次"));
                }}
              >
                <svg className="check-drawn" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" pathLength="1" /></svg>
                标为已读
              </button>
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="conversation-action-friend"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  navigate(`/friend/${c.friendId}`);
                }}
              >
                <Icon name="user" size={19} />
                查看朋友详情
              </button>
              <button
                type="button"
                className="danger-button pressable"
                data-testid="conversation-action-delete"
                onClick={() => {
                  setConfirmDelete(actionFor);
                  setActionFor(null);
                }}
              >
                <Icon name="trash" size={19} />
                删除会话
                <small className="menu-item__hint">朋友与记忆保留</small>
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} testId="conversation-delete-dialog" closeOnMask={false} closeDisabled={deleteBusy} title={<>删除与「{displayName(confirmDelete)}」的会话？</>}>
            <p className="form-error">只删除聊天记录，朋友与记忆保留。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button pressable" disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={deleteBusy} testId="conversation-delete-confirm" onConfirm={() => {
                  const c = confirmDelete;
                  if (pendingDelete && pendingDelete.friendId !== c.friendId) {
                    if (pendingTimer.current) clearTimeout(pendingTimer.current);
                    flushPendingDelete(pendingDelete);
                  }
                  setDeleteBusy(false);
                  setConfirmDelete(null);
                  setPendingDelete(c);
                  if (pendingTimer.current) clearTimeout(pendingTimer.current);
                  pendingTimer.current = setTimeout(() => {
                    setPendingDelete(null);
                    flushPendingDelete(c);
                  }, 5000);
                }}>
                {deleteBusy ? "删除中…" : "确认删除"}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}
      {pendingDelete ? (
        <div className="toast toast--action" role="status" data-testid="conversation-undo-bar">
          <span>已删除与「{displayName(pendingDelete)}」的会话</span>
          <button
            type="button"
            className="toast__action pressable"
            data-testid="conversation-undo"
            onClick={() => {
              if (pendingTimer.current) clearTimeout(pendingTimer.current);
              setPendingDelete(null);
            }}
          >
            撤销
          </button>
        </div>
      ) : toast ? (
        <div className="toast" role="status" data-testid="messages-toast">
          {toast}
        </div>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// P02 通讯录页
// ---------------------------------------------------------------------------

const KNOWN_GROUPS_KEY = "xuyu.contacts.knownGroups";
/** 已知分组注册表（前端本地）：后端无分组实体，空组靠此保留显示；删组/改名需后端分组表。 */
function loadKnownGroups(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KNOWN_GROUPS_KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string" && g.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function ContactsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "contacts";
  const [friends, setFriends] = useState<FriendListItem[]>(() => tabDataCache.contacts ?? []);
  const [actionFor, setActionFor] = useState<FriendListItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<FriendListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  // 分组入口唯一处：朋友菜单「设置分组」抽屉（选组/新建/改名/删除都在该抽屉）。
  // 通讯录不再设搜索（找人走消息页全局搜索一份）、分组 chip、折叠与字母索引。
  const [moveFor, setMoveFor] = useState<FriendListItem | null>(null);
  const [moveGroup, setMoveGroup] = useState("");
  // M9⑧：分组改名 / 删除（friend_groups 实体表）
  const [renameFor, setRenameFor] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [moveBusy, setMoveBusy] = useState(false);
  const [groupOpBusy, setGroupOpBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(() => tabDataCache.contacts != null);
  const [knownGroups, setKnownGroups] = useState<string[]>(loadKnownGroups);
  const [toast, setToast] = useToast();

  const reload = () =>
    api.friendList()
      .then((list) => {
        tabDataCache.contacts = list;
        setFriends(list);
        setLoadError(false);
        // M9⑧：分组实体表——见过的分组 ensure 入库（空组持久化、进备份）；
        // 列表以后端 friend_groups 为准，本地注册表仅作加载首帧兜底。
        const seen = [...new Set(list.map((f) => f.groupName?.trim()).filter((g): g is string => !!g))];
        void Promise.all(seen.map((g) => m9Api.groupEnsure(g).catch(() => null))).then(() =>
          m9Api.groupList()
        ).then((gs) => {
          setKnownGroups(gs.map((g) => g.name));
        }).catch(() => undefined);
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoaded(true));

  useEffect(() => {
    if (active) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- active 变化时重拉，reload 闭包读最新状态
  }, [active]);

  // 分组计数（设置分组抽屉用，含空组）；无分组归「未分组」
  // （新建默认无分组，不预选任何组），未分组/示例排末尾。
  const groupCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of knownGroups) if (!map.has(g)) map.set(g, 0);
    for (const f of friends) {
      const g = f.groupName?.trim() || "未分组";
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => {
      const rank = (g: string) => (g === "示例" ? 2 : g === "未分组" ? 1 : 0);
      return rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0], "zh-Hans-CN");
    });
  }, [friends, knownGroups]);

  // 分组段：只显示有人的组（空组不占屏、不留占位文案）；段内按显示名排序。
  const groups = useMemo(
    () =>
      groupCounts
        .map(([g]) => {
          const list = friends
            .filter((f) => (f.groupName?.trim() || "未分组") === g)
            .sort((a, b) => displayName(a).localeCompare(displayName(b), "zh-Hans-CN"));
          return [g, list] as const;
        })
        .filter(([, list]) => list.length > 0),
    [groupCounts, friends],
  );

  // 长按导出数据（定版）：单朋友 .xuyu 包（全范围、不加密、不含 API Key）
  const [exportingId, setExportingId] = useState<string | null>(null);
  // 导出前扫描命中待确认（不静默删改）：确认后带 scanConfirmed 原样导出
  const [scanPending, setScanPending] = useState<{ report: ExportScanReport; friend: FriendListItem } | null>(null);
  const exportFriendData = async (f: FriendListItem, scanConfirmed = false) => {
    if (exportingId) return;
    setExportingId(f.id);
    try {
      // 导出前扫描：无命中直出；有命中弹确认抽屉，不静默删改原文
      if (!scanConfirmed) {
        const report = await m9Api.friendPackScan(
          f.id,
          { persona: true, chat: true, memories: true, moments: true },
          true,
        );
        if (exportScanNeedsConfirm(report)) {
          setScanPending({ report, friend: f });
          return;
        }
      }
      const res = await m9Api.friendPackExport(
        f.id,
        { persona: true, chat: true, memories: true, moments: true },
        null,
        "xuyu",
        true, // 预扫干净/已确认都传 true 消双扫
      );
      if (!res.b64) {
        // 大包流式落盘、b64 为空：不分享空文件，只报已存路径
        setToast(`数据包较大，已保存：${res.savedPath}`);
        return;
      }
      const bin = Uint8Array.from(atob(res.b64), (c) => c.charCodeAt(0));
      const file = new File([bin], res.fileName, { type: "application/octet-stream" });
      const nav = navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean;
        share?: (d: { files: File[]; title?: string }) => Promise<void>;
      };
      if (nav.canShare?.({ files: [file] }) && nav.share) {
        await nav.share({ files: [file], title: "絮语朋友数据" });
        setToast(`已调起系统分享（${displayName(f)}的数据，不含 API Key）`);
      } else if (typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = res.fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setToast(`已导出 ${res.fileName}（不含 API Key）`);
      } else {
        setToast(`已保存：${res.savedPath}`);
      }
    } catch (e) {
      setToast(`导出失败：${String(e)}`);
    } finally {
      setExportingId(null);
    }
  };

  return (
    <>
            <div
        className="page-scroll contacts-scroll"
        data-testid="scroll-contacts"
        data-scroll-key="contacts"
      >
        <PageHeader
          title="通讯录"
          testId="header-contacts"
          right={
            <>
              <PluginSlot id="topbar.slot" />
              <button
              type="button"
              className="icon-button pressable"
              aria-label="添加朋友"
              data-testid="contacts-plus"
              onClick={() => navigate("/friend-new")}
            >
              <Icon name="plus" size={22} />
              </button>
            </>
          }
        />
        {!loaded && friends.length === 0 ? (
          <TabSkeleton tab="contacts" />
        ) : loaded && loadError && friends.length === 0 ? (
          <div className="state-card" data-testid="contacts-load-error">
            <p className="state-card__title">通讯录没加载出来</p>
            <p className="state-card__hint">本地数据读取失败，点重试再试一次</p>
            <button type="button" className="primary-button pressable" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : loaded && friends.length === 0 ? (
          <div className="state-card" data-testid="contacts-empty">
            <Icon name="users" size={28} />
            <p>还没有朋友</p>
            <p className="state-card__hint">新建或导入一位朋友，开始聊天</p>
            <button
              type="button"
              className="primary-button pressable"
              onClick={() => navigate("/friend-new")}
              data-testid="contacts-empty-add"
            >
              新建朋友
            </button>
            {/* M4 审计⑥：空状态双按钮——导入入口直达 */}
            <button
              type="button"
              className="ghost-button pressable"
              onClick={() => {
                navHint.friendPageTab = "import";
                navigate("/friend-new");
              }}
              data-testid="contacts-empty-import"
            >
              导入角色卡
            </button>
          </div>
        ) : (
          <>
            {groups.map(([group, list]) => (
            <section key={group} className="contact-group stagger-in" data-testid={`contact-group-${group}`}>
              <p className="contact-group__title" data-testid={`contact-group-title-${group}`}>
                {group} · {list.length}
              </p>
              {list.map((f) => {
                const resting = isResting(f.id, { wakeStart: f.wakeStart, wakeEnd: f.wakeEnd });
                return (
                    <LongPressable
                      key={f.id}
                      nested
                      className="friend-row pressable"
                      testId={`contacts-friend-${f.id}`}
                      onClick={() => navigate(`/friend/${f.id}`)}
                      onLongPress={() => setActionFor(f)}
                    >
                      <button
                        type="button"
                        className="row-main pressable"
                        data-testid={`contacts-open-${f.id}`}
                        aria-label={`${displayName(f)}，${resting ? "休息中" : "在线"}${f.signature ? `，${f.signature}` : ""}`}
                        onClick={(e) => { e.stopPropagation(); navigate(`/friend/${f.id}`); }}
                      >
                      {/* 状态只用绿/灰点（定版）：头像右下角点，关作息恒绿，无可见状态文字 */}
                      <span className="conversation-row__avatarwrap">
                        <Avatar src={f.avatar} name={f.name} />
                        <span
                          className={`status-dot ${resting ? "" : "status-dot--ok"}`}
                          data-testid={`contacts-status-${f.id}`}
                          role="img"
                          aria-label={resting ? "休息中" : "在线"}
                        />
                      </span>
                      <span className="friend-row__text">
                        <span className="friend-row__name">
                          <span className="friend-row__name-text">{displayName(f)}</span>
                        </span>
                        {f.signature ? (
                          <span className="friend-row__signature" data-testid={`contacts-sign-${f.id}`}>
                            {f.signature}
                          </span>
                        ) : null}
                      </span>
                      </button>
                      {/* 长按菜单的点按替代入口（触控 ≥44dp） */}
                      <button
                        type="button"
                        className="icon-button row-more pressable"
                        aria-label={`${displayName(f)}的朋友操作`}
                        data-testid={`contacts-more-${f.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionFor(f);
                        }}
                      >
                        <Icon name="more-horizontal" size={18} />
                      </button>
                    </LongPressable>
                );
              })}
            </section>
          ))}
          </>
        )}
        <p className="contacts-meta" data-testid="contacts-count">
          共 {friends.length} 位朋友 · 数据只保存在本机
        </p>
      </div>

      {actionFor ? (
        <Sheet onClose={() => setActionFor(null)} testId="contacts-action-sheet" title={<>{displayName(actionFor)}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="contacts-action-message"
                onClick={() => {
                  navigate(`/chat/${actionFor.id}`);
                  setActionFor(null);
                }}
              >
                <Icon name="message-circle" size={19} />
                发消息
              </button>
              
              <button
                type="button"
                className="ghost-button pressable"
                data-testid="contacts-action-move-group"
                onClick={() => {
                  setMoveFor(actionFor);
                  setMoveGroup(actionFor.groupName ?? "");
                  setActionFor(null);
                }}
              >
                <Icon name="square" size={19} />
                设置分组
                <small className="menu-item__hint">当前「{actionFor.groupName?.trim() || "未分组"}」</small>
              </button>
              
              
              <button
                type="button"
                className="danger-button pressable"
                data-testid="contacts-action-delete"
                onClick={() => {
                  setConfirmDelete(actionFor);
                  setActionFor(null);
                }}
              >
                <Icon name="trash" size={19} />
                删除朋友
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} testId="contacts-delete-dialog" closeOnMask={false} closeDisabled={deleting} title={<>删除这位朋友？</>}>
            <p className="sheet__hint">
              {displayName(confirmDelete)}的人设、记忆、聊天记录与他的动态会一并删除，无法恢复。建议先把这位朋友的数据单独导出留底。
            </p>
            <div className="form-actions form-actions--column">
              <button type="button" className="ghost-button pressable" data-testid="contacts-delete-export-first" disabled={deleting}
                onClick={() => { const f = confirmDelete; setConfirmDelete(null); void exportFriendData(f); }}>
                先导出他的数据
              </button>
              <button type="button" className="ghost-button pressable" data-testid="contacts-delete-cancel" disabled={deleting}
                onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={deleting} testId="contacts-delete-confirm" onConfirm={async () => {
                  if (deleting) return;
                  setDeleting(true);
                  try {
                    await api.friendDelete(confirmDelete.id);
                    setConfirmDelete(null);
                    await reload();
                  } catch {
                    setToast("删除朋友没成功，再试一次");
                  } finally {
                    setDeleting(false);
                  }
                }}>
                {deleting ? "删除中…" : "确认删除"}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}
      {scanPending ? (
        <ExportScanSheet
          report={scanPending.report}
          busy={exportingId !== null}
          onCancel={() => setScanPending(null)}
          onConfirm={() => {
            const f = scanPending.friend;
            setScanPending(null);
            void exportFriendData(f, true);
          }}
        />
      ) : null}
      {toast ? (
        <div className="toast" role="status" data-testid="contacts-toast">
          {toast}
        </div>
      ) : null}
      {moveFor ? (
        <Sheet onClose={() => { setMoveFor(null); setRenameFor(null); }} testId="contacts-move-group-sheet" closeDisabled={moveBusy || groupOpBusy} title={<>为{displayName(moveFor)}设置分组</>}>
            <div className="group-chip-row" role="group" aria-label="选择分组">
              {groupCounts.map(([g, count]) => (
                <button
                  key={g}
                  type="button"
                  className={`friend-chip pressable ${(g === "未分组" ? moveGroup === "" || moveGroup === g : moveGroup === g) ? "friend-chip--active" : ""}`}
                  aria-pressed={g === "未分组" ? moveGroup === "" || moveGroup === g : moveGroup === g}
                  data-testid={`contacts-move-chip-${g}`}
                  onClick={() => setMoveGroup(g === "未分组" ? "" : g)}
                >
                  {(g === "未分组" ? moveGroup === "" || moveGroup === g : moveGroup === g) ? (
                    <svg className="check-drawn" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" pathLength="1" /></svg>
                  ) : null}
                  <span className="friend-chip__label">{g}</span> <span className="friend-chip__count">{count}</span>
                </button>
              ))}
            </div>
            <input
              className="text-input"
              placeholder="新建分组并移入"
              aria-label="新建分组名"
              data-testid="contacts-move-input"
              maxLength={8}
              value={moveGroup}
              onChange={(e) => setMoveGroup(e.target.value)}
            />
            {/* 分组管理唯一处（改名 / 删除，空组也在）：删分组不删朋友，只清归属 */}
            <div className="group-manage" data-testid="contacts-group-manage">
              {knownGroups.map((g) => (
                <div className="group-manage__row" key={g}>
                  {renameFor === g ? (
                    <>
                      <input className="text-input" data-testid="contacts-group-rename-input" aria-label="分组名称" value={renameText} maxLength={8}
                        onChange={(e) => setRenameText(e.target.value)} />
                      <button type="button" className="ghost-button pressable" data-testid="contacts-group-rename-ok"
                        disabled={groupOpBusy}
                        onClick={async () => {
                          const name = renameText.trim();
                          if (!name || name === g) { setRenameFor(null); return; }
                          if (groupOpBusy) return;
                          if (knownGroups.includes(name)) { setToast(`已有分组「${name}」`); return; }
                          setGroupOpBusy(true);
                          try {
                            const gs = await m9Api.groupList();
                            const target = gs.find((x) => x.name === g);
                            if (!target) throw new Error("group-not-found");
                            await m9Api.groupRename(target.id, name);
                            setRenameFor(null);
                            setToast(`已改名为「${name}」`);
                            void reload();
                          } catch {
                            setToast("改名没成功，再试一次");
                          } finally {
                            setGroupOpBusy(false);
                          }
                        }}>保存</button>
                      <button type="button" className="ghost-button pressable" onClick={() => setRenameFor(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <span className="group-manage__name">{g}</span>
                      <span className="group-manage__count">{groupCounts.find(([name]) => name === g)?.[1] ?? 0} 位朋友</span>
                      <button type="button" className="ghost-button pressable" data-testid="contacts-group-rename"
                        onClick={() => { setRenameFor(g); setRenameText(g); }}>改名</button>
                      <button type="button" className="danger-button pressable" data-testid="contacts-group-delete" disabled={groupOpBusy}
                        onClick={async () => {
                          if (groupOpBusy) return;
                          setGroupOpBusy(true);
                          try {
                            const gs = await m9Api.groupList();
                            const target = gs.find((x) => x.name === g);
                            if (!target) throw new Error("group-not-found");
                            await m9Api.groupDelete(target.id);
                            setToast(`已删除分组「${g}」，组内朋友不受影响`);
                            void reload();
                          } catch {
                            setToast("删除没成功，再试一次");
                          } finally {
                            setGroupOpBusy(false);
                          }
                        }}>删除</button>
                    </>
                  )}
                </div>
              ))}
            </div>
            <div className="form-actions">
              <button type="button" className="ghost-button pressable" disabled={moveBusy} onClick={() => { setMoveFor(null); setRenameFor(null); }}>
                取消
              </button>
              <button
                type="button"
                className="primary-button pressable"
                disabled={moveBusy}
                data-testid="contacts-move-confirm"
                onClick={async () => {
                  if (moveBusy) return;
                  setMoveBusy(true);
                  const f = moveFor;
                  const target = moveGroup.trim();
                  try {
                    await api.friendSetGroup(f.id, target && target !== "未分组" ? target : null);
                    if (target && target !== "未分组") {
                      // M9⑧：新分组入实体表（空组也持久化、进备份）
                      await m9Api.groupEnsure(target).catch(() => null);
                    }
                    setMoveFor(null);
                    setToast(target && target !== "未分组" ? `已移到「${target}」` : "已移到「未分组」");
                    void reload();
                  } catch {
                    setToast("移动分组没成功，再试一次");
                  } finally {
                    setMoveBusy(false);
                  }
                }}
              >
                {moveBusy ? "移动中…" : "移动"}
              </button>
            </div>
        </Sheet>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// P03 动态页（动态流：宫格布局）
// ---------------------------------------------------------------------------

// 动态卡/互动/浮动条/评论条/操作抽屉/表情网格：与详情、个人列表共用
// MomentPages 的同一份组件（MomentCard 等），本文件不再复制。
// 微信式浮动条形态不变：点「··」左侧滑出「♡赞|💬评论」，点赞原地切换不卸载。

function MomentsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "moments";
  const [moments, setMoments] = useState<Awaited<ReturnType<typeof socialApi.momentList>>>(
    () => tabDataCache.moments ?? [],
  );
  const [loaded, setLoaded] = useState(() => tabDataCache.moments != null);
  const [menuFor, setMenuFor] = useState<Awaited<ReturnType<typeof socialApi.momentList>>[number] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Awaited<ReturnType<typeof socialApi.momentList>>[number] | null>(null);
  const [toast, setToast] = useToast();
  // H2A：封面 + 我的头像名字顶部
  const [me, setMe] = useState<MeProfile | null>(null);
  // 动态作者显示名：MomentRow 只有 authorName（网名），按 authorFriendId 映射备注
  const [authorMap, setAuthorMap] = useState<Map<string, FriendListItem>>(new Map());
  const [loadError, setLoadError] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // 动态封面背景（可换、本地持久化）：settings 表 moments.cover 为准，
  // localStorage 镜像兜底（无后端预览环境）；空 = 默认蓝灰渐变。
  const [cover, setCover] = useState<string | null>(null);
  // 封面入口回动态页（1.0.18）：点封面才浮现换/恢复默认胶囊，无提示文案、
  // 无蓝色点按阴影（既定规则）；外观页高级区保留第二入口，同 key 不冲突。
  const [coverActionsOpen, setCoverActionsOpen] = useState(false);
  const [coverCropFile, setCoverCropFile] = useState<File | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  const coverInputRef = useRef<HTMLInputElement>(null);
  /** 先落 settings 表成功才更新 UI/镜像：失败明示且保留旧封面，
   * 不假报成功、不让旧图在下次读取时「复活」盖掉新图（审计缺陷 1/2）。 */
  const persistCover = async (dataUrl: string | null) => {
    if (coverBusy) return;
    setCoverBusy(true);
    try {
      await api.settingSet(SETTING_KEYS.momentsCover, dataUrl ?? "");
      setCover(dataUrl);
      try {
        if (dataUrl) localStorage.setItem(SETTING_KEYS.momentsCover, dataUrl);
        else localStorage.removeItem(SETTING_KEYS.momentsCover);
      } catch { /* 配额不足时以 settings 表为准 */ }
      setCoverActionsOpen(false);
      setToast(dataUrl ? "封面已更新" : "已恢复默认封面");
    } catch {
      setToast("封面保存失败，再试一次");
    } finally {
      setCoverBusy(false);
    }
  };
  const [loadMoreBusy, setLoadMoreBusy] = useState(false);
  // 集成轮：信息流点赞（后端真数据）/ 图片预览，与 MomentPages 同源
  const [socials, setSocials] = useState<Map<string, MomentSocialView>>(new Map());
  const [commentsMap, setCommentsMap] = useState<Map<string, MomentCommentView[]>>(new Map());
  const [preview, setPreview] = useState<{ images: string[]; index: number } | null>(null);
  const [likeBusy, setLikeBusy] = useState<string | null>(null);
  // 微信式互动：··浮动条（同时只开一条）+ 底部评论输入条
  const [actionFor, setActionFor] = useState<string | null>(null);
  const [commentTarget, setCommentTarget] = useState<{ id: string; replyName?: string; replyTo?: MomentReplyTo } | null>(null);
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const commentInputRef = useRef<HTMLInputElement>(null);

  const refreshSocial = (id: string) =>
    Promise.all([
      m9Api.momentSocial(id).catch(() => null),
      m9Api.momentCommentList(id).catch(() => null),
    ]).then(([social, comments]) => {
      if (social) setSocials((prev) => new Map(prev).set(id, social));
      if (comments) setCommentsMap((prev) => new Map(prev).set(id, comments));
    });
  const loadSocials = (rows: Awaited<ReturnType<typeof socialApi.momentList>>) => {
    void Promise.all(
      rows.map((m) => m9Api.momentSocial(m.id).then((v) => [m.id, v] as const).catch(() => null)),
    ).then((pairs) => {
      setSocials((prev) => {
        const next = new Map(prev);
        for (const pair of pairs) if (pair) next.set(pair[0], pair[1]);
        return next;
      });
      // 只给有评论的条目拉评论列表（本地调用，避免 50 条全量请求）
      for (const pair of pairs) {
        if (pair && pair[1].commentCount > 0) {
          void m9Api.momentCommentList(pair[0])
            .then((list) => setCommentsMap((prev) => new Map(prev).set(pair[0], list)))
            .catch(() => undefined);
        }
      }
    });
  };
  const toggleLike = (m: Awaited<ReturnType<typeof socialApi.momentList>>[number]) => {
    if (likeBusy) return;
    setLikeBusy(m.id);
    // 浮动条不卸载（微信行为）：赞/取消原地变字，关条只靠点 ·· / 点卡片 / 点评论。
    // 旧版此处 setActionFor(null) 卸载后再开重跑入场动画 = 双影闪烁，已删。
    void m9Api
      .momentLikeToggle(m.id)
      .then(() => refreshSocial(m.id))
      .catch(() => setToast("点赞没成功，再试一次"))
      .finally(() => setLikeBusy(null));
  };
  const scrollMomentIntoView = (id: string) => {
    document
      .querySelector(`[data-testid="moment-${id}"]`)
      ?.scrollIntoView?.({ block: "end", behavior: "smooth" });
  };
  const openComment = (id: string, reply?: MomentReplyTo) => {
    setActionFor(null);
    setEmojiOpen(false);
    setCommentTarget((prev) => {
      if (!prev || prev.id !== id) setCommentText("");
      return { id, replyName: reply?.name, replyTo: reply };
    });
  };
  // 评论条打开/键盘升起（visualViewport 变化）时把目标条目滚到可见区，
  // 输入框自动聚焦；scroll-margin-bottom（social.css）给评论条+底栏留位。
  useEffect(() => {
    if (!commentTarget) return;
    commentInputRef.current?.focus();
    const t = window.setTimeout(() => scrollMomentIntoView(commentTarget.id), 320);
    const vv = window.visualViewport;
    const onResize = () => scrollMomentIntoView(commentTarget.id);
    vv?.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(t);
      vv?.removeEventListener("resize", onResize);
    };
  }, [commentTarget]);
  const sendComment = () => {
    const v = commentText.trim();
    if (!v || !commentTarget || commentBusy) return;
    const id = commentTarget.id;
    setCommentBusy(true);
    void m9Api
      .momentCommentAdd(id, v, commentTarget.replyTo ?? null)
      .then((created) => {
        // 发送后直接追加到互动区，再刷新计数与完整列表对齐后端
        setCommentsMap((prev) => {
          const next = new Map(prev);
          next.set(id, [...(next.get(id) ?? []), created]);
          return next;
        });
        setCommentText("");
        setCommentTarget(null);
        setEmojiOpen(false);
        void refreshSocial(id);
      })
      .catch((e) => setToast(String(e)))
      .finally(() => setCommentBusy(false));
  };
  const commentAuthorName = (c: MomentCommentView) =>
    c.authorKind === "me"
      ? (me?.name ?? c.authorName ?? "我")
      : c.authorFriendId
        ? displayName(authorMap.get(c.authorFriendId) ?? { name: c.authorName })
        : c.authorName;

  const reload = () =>
    socialApi
      .momentList(null, 50)
      .then((rows) => {
        tabDataCache.moments = rows;
        setMoments(rows);
        setLoadError(false);
        setLoaded(true);
        loadSocials(rows);
      })
      .catch(() => {
        setLoadError(true);
        setLoaded(true);
      });


  useEffect(() => {
    if (active) {
      try { localStorage.removeItem("xuyu.moments.reducedAuthors"); } catch { /* 简洁剔除后清理存量键 */ }
      void reload();
      void socialApi.meProfileGet().then(setMe).catch(() => undefined);
      void api
        .settingGet(SETTING_KEYS.momentsCover)
        .then((v) => {
          if (v) setCover(v);
          else {
            try { setCover(localStorage.getItem(SETTING_KEYS.momentsCover)); } catch { /* 忽略 */ }
          }
        })
        .catch(() => {
          try { setCover(localStorage.getItem(SETTING_KEYS.momentsCover)); } catch { /* 忽略 */ }
        });
      void api.friendList().then((list) => setAuthorMap(new Map(list.map((f) => [f.id, f])))).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- active 变化时重拉封面/作者，闭包读最新状态
  }, [active]);

  return (
    <>
            <div className="page-scroll" data-testid="scroll-moments" data-scroll-key="moments">
        <PageHeader
          title="动态"
          testId="header-moments"
          right={
            <>
              <PluginSlot id="topbar.slot" />
              <button
              type="button"
              className="icon-button pressable"
              aria-label="发布动态"
              data-testid="moments-publish"
              onClick={() => navigate("/moment-publish")}
            >
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 8h3l2-2.5h6L17 8h3v11H4z" />
                <circle cx="12" cy="13" r="3.4" />
              </svg>
              </button>
            </>
          }
        />
        {/* 定版 Demo 封面：210 渐变 + 右下名字/64 头像压边，随流滚动 */}
        <div
          className="moments-cover"
          data-testid="moments-cover"
          role="button"
          tabIndex={0}
          aria-expanded={coverActionsOpen}
          aria-label={`动态封面，${me?.name ?? "我"}，点按${coverActionsOpen ? "收起" : "展开"}换封面操作`}
          onClick={() => setCoverActionsOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setCoverActionsOpen((v) => !v); }
          }}
        >
          {/* 封面用 img 绝对铺满而非 background-image：真机出现过 background
              纵向平铺重复、顶部一道接缝横带；img + object-fit:cover 完整显示无接缝，
              渐变垫底，破图隐藏露渐变不塌陷 */}
          <div className="moments-cover__bg" aria-hidden="true">
            {cover ? (
              <img src={cover} alt="" className="moments-cover__img" onError={hideBrokenImg} />
            ) : null}
          </div>
          <div className="moments-cover__who">
            <span className="moments-cover__name">{me?.name ?? "我"}</span>
            <span className="moments-cover__avatar">
              <Avatar src={me?.avatar ?? null} name={me?.name ?? "我"} size={64} />
            </span>
          </div>
          {coverActionsOpen ? (
            <div className="moments-cover__actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="moments-cover__action"
                data-testid="moments-cover-change"
                disabled={coverBusy}
                onClick={() => coverInputRef.current?.click()}
              >
                换封面
              </button>
              {cover ? (
                <button
                  type="button"
                  className="moments-cover__action"
                  data-testid="moments-cover-reset"
                  disabled={coverBusy}
                  onClick={() => void persistCover(null)}
                >
                  恢复默认
                </button>
              ) : null}
            </div>
          ) : null}
          <input
            ref={coverInputRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="选择封面背景图片"
            data-testid="moments-cover-input"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              e.target.value = "";
              if (f) setCoverCropFile(f);
            }}
          />
        </div>
        {!loaded && moments.length === 0 ? (
          <TabSkeleton tab="moments" />
        ) : loaded && loadError && moments.length === 0 ? (
          <div className="state-card" data-testid="moments-load-error">
            <p className="state-card__title">动态没加载出来</p>
            <p className="state-card__hint">本地数据读取失败，点重试再试一次</p>
            <button type="button" className="primary-button pressable" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : loaded && moments.length === 0 ? (
          <div className="state-card" data-testid="moments-empty">
            <Icon name="image" size={30} />
            <p>还没有动态</p>
            <p className="state-card__hint">记录一段日常，或替朋友发条动态</p>
            <button
              type="button"
              className="primary-button pressable"
              onClick={() => navigate("/moment-publish")}
              data-testid="moments-empty-publish"
            >
              发布动态
            </button>
          </div>
        ) : (
          <div className="moment-list stagger-in" data-testid="moment-list">
            {moments.map((m) => (
              <MomentCard
                key={m.id}
                m={m}
                authorName={m.authorFriendId ? displayName(authorMap.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName}
                meName={me?.name ?? "我"}
                social={socials.get(m.id)}
                comments={commentsMap.get(m.id) ?? []}
                images={m.thumbs.length ? m.thumbs : m.images}
                timeText={fmtWhen(m.createdAt)}
                cardTestId={`moment-${m.id}`}
                imgTestId={(i) => `moment-img-${m.id}-${i}`}
                dotsTestId={`moment-dots-${m.id}`}
                barTestId={`moment-actionbar-${m.id}`}
                likeTestId={`moment-like-${m.id}`}
                commentBtnTestId={`moment-comment-btn-${m.id}`}
                interactPrefix="moment"
                actionOpen={actionFor === m.id}
                likeBusy={likeBusy === m.id}
                authorNameOf={commentAuthorName}
                onCardClick={() => { if (actionFor === m.id) setActionFor(null); else navigate(`/moment/${m.id}`); }}
                onLongPress={() => setMenuFor(m)}
                onPreview={(index) => setPreview({ images: m.images.length ? m.images : m.thumbs, index })}
                onToggleAction={() => setActionFor((v) => (v === m.id ? null : m.id))}
                onToggleLike={() => toggleLike(m)}
                onComment={() => openComment(m.id)}
                onReply={(c) => openComment(m.id, replyTargetOf(c, commentAuthorName(c)))}
              />
            ))}
            {moments.length >= 50 ? (
              <button
                type="button"
                className="ghost-button conv-loadmore pressable"
                data-testid="moments-loadmore"
                disabled={loadMoreBusy}
                onClick={() => {
                  if (loadMoreBusy) return;
                  setLoadMoreBusy(true);
                  const last = moments[moments.length - 1];
                  void socialApi
                    .momentList(null, 50, last?.createdAt ?? null)
                    .then((rows) => {
                      setMoments((prev) => [...prev, ...rows.filter((r) => !prev.some((x) => x.id === r.id))]);
                      loadSocials(rows);
                    })
                    .catch(() => setToast("加载更多没成功，再试一次"))
                    .finally(() => setLoadMoreBusy(false));
                }}
              >
                {loadMoreBusy ? "加载中…" : "加载更多动态"}
              </button>
            ) : null}
          </div>
        )}
        <p className="moments-foot-note">动态只在本机生成与保存，不联网同步</p>
      </div>
      {commentTarget ? (
        <MomentCommentBar
          replyName={commentTarget.replyName}
          text={commentText}
          busy={commentBusy}
          emojiOpen={emojiOpen}
          inputRef={commentInputRef}
          inputTestId="moment-comment-input"
          onText={setCommentText}
          onEmojiOpen={setEmojiOpen}
          onSend={sendComment}
          onClose={() => { setCommentTarget(null); setEmojiOpen(false); }}
          onFocus={() => window.setTimeout(() => scrollMomentIntoView(commentTarget.id), 320)}
        />
      ) : null}
      {menuFor ? (
        <MomentMenuSheet
          sheetTestId="moment-menu"
          copyTestId="moment-menu-copy"
          deleteTestId="moment-menu-delete"
          onClose={() => setMenuFor(null)}
          onCopy={() => {
            const text = menuFor.content;
            setMenuFor(null);
            copyMomentText(text, setToast);
          }}
          onDelete={() => {
            setConfirmDelete(menuFor);
            setMenuFor(null);
          }}
        />
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} closeOnMask={false} closeDisabled={deleteBusy} title={<>删除这条动态？</>}>
            <p className="form-error">删除后不可恢复。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={deleteBusy} testId="moment-delete-confirm" onConfirm={() => {
                  if (deleteBusy) return;
                  const target = confirmDelete;
                  setDeleteBusy(true);
                  void socialApi
                    .momentDelete(target.id)
                    .then(() => { setConfirmDelete(null); reload(); })
                    .catch(() => setToast("删除没成功，再试一次"))
                    .finally(() => setDeleteBusy(false));
                }}>
                {deleteBusy ? "删除中…" : "确认删除"}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}

      {coverCropFile ? (
        <Suspense fallback={null}>
          <ImageCropper
            file={coverCropFile}
            aspect="wide"
            title="裁剪动态封面"
            onCancel={() => setCoverCropFile(null)}
            onConfirm={(dataUrl) => {
              setCoverCropFile(null);
              void persistCover(dataUrl);
            }}
          />
        </Suspense>
      ) : null}
      {preview ? (
        <MomentPreview
          images={preview.images}
          index={preview.index}
          onIndex={(i) => setPreview((v) => (v ? { ...v, index: i } : v))}
          onClose={() => setPreview(null)}
          onToast={setToast}
        />
      ) : null}
      {toast ? (
        <div className="toast" role="status" data-testid="moments-toast">
          {toast}
        </div>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// P04 我的页
// ---------------------------------------------------------------------------

// 定版 Demo 九宫格图标（20px / stroke 1.9 / ink-2）
function EntryIcon({ pageId }: { pageId: string }) {
  const common = {
    width: 20,
    height: 20,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (pageId) {
    case "P03M":
      return (<svg {...common}><rect x="3.5" y="3.5" width="17" height="17" rx="4" /><circle cx="9" cy="9" r="1.6" /><path d="m4 18 5-5 3.5 3.5L16 13l4 4" /></svg>);
    case "P12":
      return (<svg {...common}><path d="M12 3 4 7v10l8 4 8-4V7z" /><path d="m4 7 8 4 8-4M12 11v10" /></svg>);
    case "P11":
      return (<svg {...common}><path d="M9 3v4M15 3v4M6 7h12v4a6 6 0 0 1-12 0zM12 17v4" /></svg>);
    case "P14":
      return (<svg {...common}><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" /></svg>);
    default:
      return (<svg {...common}><path d="M5 4h14M5 9h14M5 14h9M5 19h6" /></svg>);
  }
}

// 宫格只留高频入口；主题外观/数据备份/关于与设置通用组重复，已移出宫格，
// 只保留设置内一处（设置页通用组）。
const ME_ENTRIES: ReadonlyArray<{
  path: string;
  pageId: string;
  title: string;
  icon: "puzzle" | "server" | "settings" | "image";
  testId?: string;
}> = [
  { path: "/moment-list/me", pageId: "P03M", title: "我的动态", icon: "image", testId: "me-moments-entry" },
  { path: "/model-service", pageId: "P12", title: "模型服务", icon: "server" },
  { path: "/plugins", pageId: "P11", title: "插件中心", icon: "puzzle" },
  { path: "/settings", pageId: "P14", title: "设置", icon: "settings" },
];

function MeTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "me";
  const [profile, setProfile] = useState<MeProfile | null>(() => tabDataCache.me?.profile ?? null);
  const [stats, setStats] = useState<GlobalStats | null>(() => tabDataCache.me?.stats ?? null);
  const [statsError, setStatsError] = useState(false);
  // M9⑨：月度 Token 预算（80% 提醒）与本地占用（后端 settings / 文件系统统计）
  const [budget, setBudget] = useState<Awaited<ReturnType<typeof m9Api.tokenBudget>> | null>(null);
  const [toast, setToast] = useToast();

  useEffect(() => {
    if (!active) return;
    void socialApi.meProfileGet().then((p) => {
      const next = p ?? { name: "我", avatar: null, signature: "" };
      tabDataCache.me = { profile: next, stats: tabDataCache.me?.stats ?? null };
      setProfile(next);
    }).catch(() => undefined);
    void socialApi
      .globalStats()
      .then((st) => {
        tabDataCache.me = { profile: tabDataCache.me?.profile ?? null, stats: st };
        setStats(st);
        setStatsError(false);
      })
      .catch(() => setStatsError(true));
    m9Api.tokenBudget().then((b) => { setBudget(b); }).catch(() => undefined);
  }, [active]);
  const monthUsed = budget?.monthUsed ?? stats?.monthTotalTokens;
  const monthlyBudget = budget?.monthlyBudget ?? 0;
  const budgetPct =
    monthlyBudget > 0 && monthUsed != null ? Math.min(100, Math.round((monthUsed / monthlyBudget) * 100)) : null;

  return (
    <>
            <div className="page-scroll" data-testid="scroll-me" data-scroll-key="me">
        <PageHeader title="我的" testId="header-me" right={<PluginSlot id="topbar.slot" />} />
        {!profile && !stats && !statsError ? (
          <TabSkeleton tab="me" />
        ) : (
        <>
        <div
          className="profile-card pressable"
          data-testid="me-profile"
          role="button"
          tabIndex={0}
          aria-label="编辑资料"
          onClick={() => navigate("/me-edit")}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); navigate("/me-edit"); } }}
        >
          <Avatar src={profile?.avatar} name={profile?.name || "我"} size={60} />
          <div className="profile-card__text">
            <p className="profile-card__name">{profile?.name || "我"}</p>
            <p className="profile-card__sub">{profile?.signature || "这个人很酷，什么都没写"}</p>
          </div>
        </div>

        <section className="token-card" data-testid="me-token-card">
          <div className="token-card__head">
            <span className="token-card__title">本月 Token</span>
            <span className="token-card__budget-label">
              {monthlyBudget > 0 ? `预算 ${formatTokens(monthlyBudget)}` : "预算不限"}
            </span>
          </div>
          <div className="token-card__big" data-testid="me-token-big">{(stats?.monthTotalTokens ?? budget?.monthUsed) == null ? "—" : (stats?.monthTotalTokens ?? budget?.monthUsed)!.toLocaleString("zh-CN")}</div>
          <div className="token-card__track" aria-hidden="true">
            <div className="token-card__fill" style={{ width: `${budgetPct ?? 0}%` }} />
          </div>
          <div className="token-card__cap">
            <span>
              {budgetPct != null ? `已用 ${budgetPct}% · ` : ""}仅统计接口真实用量
            </span>
            <span>
              剩余 {budget ? (budget.monthRemaining < 0 ? "不限" : formatTokens(budget.monthRemaining)) : "—"}
            </span>
          </div>
          {stats ? (
            <p className="token-card__detail">
              输入 {stats.monthInputTokens.toLocaleString("zh-CN")} · 输出 {stats.monthOutputTokens.toLocaleString("zh-CN")} · 累计{" "}
              {stats.totalTokens.toLocaleString("zh-CN")} · 本月 {stats.monthTurns} 次回复
              {stats.unreturnedUsageTurns > 0
                ? ` · ${stats.unreturnedUsageTurns} 次回复的服务商未返回用量`
                : ""}
            </p>
          ) : (
            <p className="token-card__hint">{statsError ? "统计暂不可用，下次进入本页自动重试" : "统计中…"}</p>
          )}
          {budget && budget.warn80 ? (
            <p className="form-error" role="alert" data-testid="me-budget-warn">
              本月已用 {budget.monthUsed.toLocaleString("zh-CN")} Token，超过提醒线的 80%。提醒线在「模型服务」里调整（唯一处，只提醒不拦截）。
            </p>
          ) : null}
        </section>
        </>
        )}

        <div className="entry-grid stagger-in" data-testid="me-entry-grid" data-plugin-slot="me-entry-grid">
          {ME_ENTRIES.map((e) => (
            <button
              type="button"
              key={e.path}
              className="entry-grid__item pressable"
              onClick={() => navigate(e.path)}
              data-testid={e.testId ?? `entry-${e.pageId.toLowerCase()}`}
            >
              <span className="entry-grid__iconbox">
                <EntryIcon pageId={e.pageId} />
              </span>
              <span>{e.title}</span>
            </button>
          ))}
        </div>

        {/* 插件宿主：我的页入口槽；标题/空态由 PluginSlot（A 组）决定，本处不留常驻标题 */}
        <PluginSlot id="mine.entries" />

        <p className="me-foot-note">无账号、无云同步，密钥不进备份包；只导出一位朋友，去他的详情 ⋯ → 导出数据。</p>
        <p className="version-line" data-testid="version-line">
          絮语 Xuyu 安卓移动端 · 版本 {__APP_VERSION__}
        </p>
        {toast ? (
          <div className="toast" role="status" data-testid="me-toast" onClick={() => setToast(null)}>
            {toast}
          </div>
        ) : null}
      </div>
    </>
  );
}

export const TAB_CONTENT: Record<TabKey, () => ReactElement> = {
  messages: MessagesTab,
  contacts: ContactsTab,
  moments: MomentsTab,
  me: MeTab,
};
