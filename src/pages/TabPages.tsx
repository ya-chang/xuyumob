import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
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
import { ImageCropper } from "../components/ImageCropper";
import { SETTING_KEYS } from "../lib/api";
import { hideBrokenImg } from "../lib/img-fallback";
import { Avatar, LongPressable } from "../components/Avatar";
import { MomentPreview } from "../components/MomentPreview";
import {
  clearReducedAuthors,
  momentAuthorKey,
  reduceAuthor,
  reducedAuthors,
} from "../lib/moment-reduced";

export { Avatar, LongPressable, avatarColor, useLongPress } from "../components/Avatar";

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

function TabSkeleton({ tab, rows = 6 }: { tab: string; rows?: number }) {
  return (
    <div className="page-skeleton tab-skeleton" data-testid={`tab-skeleton-${tab}`}
      role="status" aria-label="加载中" aria-busy="true">
      <div className="page-skeleton__card" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="page-skeleton__row">
            <span className="page-skeleton__avatar" />
            <span className="page-skeleton__lines">
              <span className="page-skeleton__line" />
              <span className="page-skeleton__line page-skeleton__line--wide" />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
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
// 左滑快捷操作（M3 审计⑨）：触摸左滑露出与长按菜单一致的操作（标已读/免打扰/删除）。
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
  const start = useRef<number | null>(null);
  const width = actions.length * 72;

  return (
    <div className="conv-swipe" data-testid={`${testId}-swipe`}>
      <div className="conv-swipe__actions" aria-hidden={!open}>
        {actions.map((a) => (
          <button
            type="button"
            key={a.testId}
            className={`conv-swipe__action ${a.danger ? "conv-swipe__action--danger" : ""}`}
            data-testid={a.testId}
            tabIndex={open ? 0 : -1}
            onClick={() => {
              setOpen(false);
              setDx(0);
              a.onClick();
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
      <div
        className="conv-swipe__row"
        style={{ transform: `translateX(${dx}px)` }}
        onTouchStart={(e) => {
          start.current = e.touches[0]?.clientX ?? null;
        }}
        onTouchMove={(e) => {
          if (start.current == null) return;
          const delta = (e.touches[0]?.clientX ?? 0) - start.current;
          if (delta < 0) setDx(Math.max(delta, -width));
        }}
        onTouchEnd={() => {
          if (dx < -width / 2) {
            setDx(-width);
            setOpen(true);
          } else {
            setDx(0);
            setOpen(false);
          }
          start.current = null;
        }}
      >
        {children}
      </div>
    </div>
  );
}

// P01 消息页
// ---------------------------------------------------------------------------

/** 顶栏＋新建抽屉（消息/通讯录共用，五项+副标题，无群聊占位）：
 *  新建朋友 / 从模板开始 / 导入人设文件 / 导入角色卡 / 扫一扫，各直达 P08 对应分段。
 *  行用专用 .plus-sheet__row（forms.css），不复用 ghost-button（其 justify-content:center
 *  曾把整行居中偏右）；图标 40 浅灰圆底、标题/副标题上下两行、行高 56。 */
function PlusSheet({ testPrefix, onClose }: { testPrefix: string; onClose: () => void }): ReactElement {
  const go = (fn: () => void) => () => { onClose(); fn(); };
  return (
    <Sheet onClose={onClose} testId={`${testPrefix}-plus-sheet`} title={<>新建</>}>
      <div className="plus-sheet-actions">
        <button type="button" className="plus-sheet__row" data-testid={`${testPrefix}-plus-new-friend`}
          onClick={go(() => { navHint.friendPageTab = "blank"; navigate("/friend-new"); })}>
          <span className="plus-sheet__ic"><Icon name="user" size={20} /></span>
          <span className="plus-sheet__text">
            <span className="plus-sheet__title">新建朋友</span>
            <small className="plus-sheet__hint">自己设定人设、作息与说话方式</small>
          </span>
        </button>
        <button type="button" className="plus-sheet__row" data-testid={`${testPrefix}-plus-template`}
          onClick={go(() => { navHint.friendPageTab = "template"; navigate("/friend-new"); })}>
          <span className="plus-sheet__ic"><Icon name="copy" size={20} /></span>
          <span className="plus-sheet__text">
            <span className="plus-sheet__title">从模板开始</span>
            <small className="plus-sheet__hint">书店店主、夜班电台主持等</small>
          </span>
        </button>
        <button type="button" className="plus-sheet__row" data-testid={`${testPrefix}-plus-import-persona`}
          onClick={go(() => { navHint.friendPageTab = "persona"; navigate("/friend-new"); })}>
          <span className="plus-sheet__ic"><Icon name="file" size={20} /></span>
          <span className="plus-sheet__text">
            <span className="plus-sheet__title">导入人设文件</span>
            <small className="plus-sheet__hint">上传 md/txt 直接变朋友</small>
          </span>
        </button>
        <button type="button" className="plus-sheet__row" data-testid={`${testPrefix}-plus-import-card`}
          onClick={go(() => { navHint.friendPageTab = "import"; navigate("/friend-new"); })}>
          <span className="plus-sheet__ic"><Icon name="download" size={20} /></span>
          <span className="plus-sheet__text">
            <span className="plus-sheet__title">导入角色卡</span>
            <small className="plus-sheet__hint">高级 · V2 格式，导入前先预览</small>
          </span>
        </button>
        <button type="button" className="plus-sheet__row" data-testid={`${testPrefix}-plus-scan`}
          onClick={go(() => {
            try { localStorage.setItem("xuyu.friendPage.scan", "1"); } catch { /* 忽略 */ }
            navigate("/friend-new");
          })}>
          <span className="plus-sheet__ic"><Icon name="aperture" size={20} /></span>
          <span className="plus-sheet__text">
            <span className="plus-sheet__title">扫一扫</span>
            <small className="plus-sheet__hint">导入朋友分享包</small>
          </span>
        </button>
      </div>
    </Sheet>
  );
}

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
  const [plusOpen, setPlusOpen] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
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
          setHits({ friends: [...remote.friends, ...localFriends.filter((h) => !seen.has(h.friendId))], messages: remote.messages, moments: remote.moments ?? [] });
        })
        .catch(() => { if (alive) setHits({ friends: localFriends, messages: [], moments: [] }); })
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
            className="primary-button"
            onClick={() => navigate("/friend-new")}
            data-testid="messages-empty-new-btn"
          >
            新建朋友
          </button>
          {/* M4 审计⑥：空状态双按钮——导入入口直达（P08 页内含角色卡导入区） */}
          <button
            type="button"
            className="ghost-button"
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
            className="primary-button"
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
              className="icon-button"
              aria-label="新建"
              data-testid="messages-plus"
              onClick={() => setPlusOpen(true)}
            >
              <Icon name="plus" size={22} />
              </button>
            </>
          }
        >
          <div className="search-box" role="search">
            <Icon name="search" size={16} />
            <input
              className="search-box__input"
              type="text"
              placeholder="搜索消息、朋友与动态"
              aria-label="搜索消息、朋友与动态"
              data-testid="messages-search-input"
              value={query}
              onFocus={() => setSearching(true)}
              onChange={(e) => setQuery(e.target.value)}
            />
            {searching ? (
              <button
                type="button"
                className="search-box__cancel"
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
              <button type="button" className="model-hint__action" onClick={() => navigate("/model-service")}>
                去绑定
              </button>
            </div>
          ) : null}
        </PageHeader>
        {searching ? (
          <div className="search-results" data-testid="search-results">
            {!query.trim() ? (
              <>
                <h3 className="search-group-title">全部朋友</h3>
                {friends.map((f) => (
                  <button
                    type="button"
                    className="search-hit"
                    key={f.id}
                    data-testid={`search-friend-${f.id}`}
                    onClick={() => navigate(`/chat/${f.id}`)}
                  >
                    <Avatar src={f.avatar} name={f.name} />
                    <span className="search-hit__text">
                      <span className="search-hit__name">{displayName(f)}</span>
                      {f.signature ? <span className="search-hit__snippet">{f.signature}</span> : null}
                    </span>
                  </button>
                ))}
              </>
            ) : searchBusy && !hits ? (
              <p className="placeholder-note" role="status">搜索中…</p>
            ) : hits && hits.friends.length === 0 && hits.messages.length === 0 && hits.moments.length === 0 ? (
              <div className="state-card" data-testid="search-empty">
                <p>没有找到「{query.trim()}」</p>
                <p className="state-card__hint">换个关键词，或检查网名 / 备注</p>
              </div>
            ) : (
              hits && (
                <>
                  {hits.friends.length > 0 ? (
                    <>
                      <h3 className="search-group-title">朋友</h3>
                      {hits.friends.map((h) => (
                        <button
                          type="button"
                          className="search-hit"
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
                          className="search-hit"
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
                            <span className="search-hit__snippet">{h.snippet}</span>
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
                          className="search-hit"
                          key={h.messageId ?? `moment-${i}`}
                          data-testid={`search-moment-${i}`}
                          onClick={() => navigate(`/moment/${h.messageId ?? ""}`)}
                        >
                          <Avatar src={h.avatar} name={h.friendName} size={36} />
                          <span className="search-hit__text">
                            <span className="search-hit__name">{h.friendName}</span>
                            <span className="search-hit__snippet">{h.snippet}</span>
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
                <button type="button" className="primary-button" onClick={() => void reload()}>
                  重试
                </button>
              </div>
            ) : loaded && conversations.length === 0 ? (
              renderEmpty()
            ) : null}
            {conversations.length > 0 ? (
              <div className="conversation-list" data-testid="conversation-list">
                {conversations.slice(0, convLimit).map((c) => {
                  const resting = isResting(c.friendId, { wakeStart: c.wakeStart, wakeEnd: c.wakeEnd });
                  return (
                    <SwipeRow
                      testId={`conversation-${c.friendId}`}
                      actions={[
                        {
                          label: "标为已读",
                          testId: `conversation-swipe-read-${c.friendId}`,
                          onClick: () => void socialApi.conversationMarkRead(c.friendId).then(reload).catch(() => setToast("标为已读没成功，再试一次")),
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
                      className={`conversation-row ${c.pinned ? "conversation-row--pinned" : ""}`}
                      testId={`conversation-${c.friendId}`}
                      ariaLabel={`${displayName(c)}${c.unread > 0 ? `，${c.unread} 条未读` : ""}${c.muted ? "，免打扰" : ""}`}
                      onClick={() => navigate(`/chat/${c.friendId}`)}
                      onLongPress={() => setActionFor(c)}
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
                      <button
                        type="button"
                        className="icon-button row-more"
                        aria-label="会话操作"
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
                    className="ghost-button conv-loadmore"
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

      {plusOpen ? <PlusSheet testPrefix="messages" onClose={() => setPlusOpen(false)} /> : null}

      {actionFor ? (
        <Sheet onClose={() => setActionFor(null)} testId="conversation-action-sheet" title={<>{displayName(actionFor)}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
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
                className="ghost-button"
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
                className="ghost-button"
                data-testid="conversation-action-read"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi.conversationMarkRead(c.friendId).then(reload).catch(() => setToast("标为已读没成功，再试一次"));
                }}
              >
                <Icon name="check" size={19} />
                标为已读
              </button>
              <button
                type="button"
                className="ghost-button"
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
                className="danger-button"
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
              <button type="button" className="ghost-button" disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={deleteBusy}
                data-testid="conversation-delete-confirm"
                onClick={() => {
                  if (deleteBusy) return;
                  const c = confirmDelete;
                  setDeleteBusy(true);
                  void socialApi
                    .conversationDelete(c.friendId)
                    .then(async () => {
                      await reload();
                      setConfirmDelete(null);
                    })
                    .catch(() => setToast("删除会话没成功，再试一次"))
                    .finally(() => setDeleteBusy(false));
                }}
              >
                {deleteBusy ? "删除中…" : "确认删除"}
              </button>
            </div>
        </Sheet>
      ) : null}
      {toast ? (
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

// 中文姓氏拼音首字母映射（M3 审计⑩）：覆盖常见姓氏，其余罕见字归 #。
// 映射方案：按姓氏首字查静态表（零依赖、零网络）；后续可扩展多音姓（单/曾/解）按名字整体修正。
const PINYIN_GROUPS: Record<string, string> = {
  A: "艾安敖",
  B: "白柏班包暴鲍贝毕边卞薄卜步",
  C: "蔡曹岑昌常巢晁陈谌程池迟褚淳崔丛",
  D: "戴党邓狄刁丁东董窦杜段",
  F: "樊范方房费冯凤傅富",
  G: "甘高葛耿龚宫勾古顾关管桂郭",
  H: "韩杭郝何贺衡洪侯胡花华黄霍惠",
  J: "嵇吉汲纪季贾简姜江蒋焦金靳荆晋",
  K: "康柯孔匡邝况",
  L: "赖蓝郎劳雷冷黎李连廉梁廖林凌刘柳龙卢鲁陆路罗骆吕",
  M: "麻马满毛茅梅孟米苗缪闵明莫牟穆",
  N: "倪聂牛农",
  O: "欧区",
  P: "潘庞裴彭皮平蒲",
  Q: "齐祁钱强乔秦邱仇屈瞿权全",
  R: "冉饶任荣阮",
  S: "沙单商尚邵佘申沈盛师施石时史舒帅司宋苏孙",
  T: "谭汤唐陶滕田童涂屠",
  W: "万汪王韦卫魏温文闻翁巫邬吴武伍",
  X: "奚席夏鲜向项萧肖谢辛邢幸熊徐许薛宣",
  Y: "严言阎颜杨姚叶殷尹应雍尤于余俞虞禹袁岳云",
  Z: "臧曾詹张章赵郑钟周朱诸庄卓宗邹左",
};
const PINYIN_MAP: Record<string, string> = (() => {
  const m: Record<string, string> = {};
  for (const [letter, chars] of Object.entries(PINYIN_GROUPS)) {
    for (const ch of chars) m[ch] = letter;
  }
  return m;
})();

function indexLetterOf(name: string): string {
  const first = name.trim().slice(0, 1);
  const upper = first.toUpperCase();
  if (/^[A-Z]$/.test(upper)) return upper;
  return PINYIN_MAP[first] ?? "#";
}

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
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 审计⑩：搜索框（名字/备注/标签）+ 长按移动分组
  const [query, setQuery] = useState("");
  const [moveFor, setMoveFor] = useState<FriendListItem | null>(null);
  const [manageGroupsOpen, setManageGroupsOpen] = useState(false);
  const [moveGroup, setMoveGroup] = useState("");
  // M9⑧：分组改名 / 删除（friend_groups 实体表）
  const [renameFor, setRenameFor] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [moveBusy, setMoveBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(() => tabDataCache.contacts != null);
  const [filterGroup, setFilterGroup] = useState<string | null>(null);
  const [knownGroups, setKnownGroups] = useState<string[]>(loadKnownGroups);
  const [plusOpen, setPlusOpen] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  const [toast, setToast] = useToast();
  const pinBusy = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchors = useRef<Map<string, HTMLDivElement>>(new Map());

  const reload = () =>
    Promise.all([api.friendList(), socialApi.conversationList().catch(() => [])])
      .then(([list, convs]) => {
        tabDataCache.contacts = list;
        setFriends(list);
        setPinnedIds(new Set(convs.filter((c) => c.pinned).map((c) => c.friendId)));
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

  // 审计⑩：搜索过滤（名字/备注/签名/标签，纯本地）
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter((f) =>
      [f.name, f.remark ?? "", f.signature ?? "", f.tags ?? ""].join(" ").toLowerCase().includes(q),
    );
  }, [friends, query]);

  // 分组：全部 + 各分组（chip 带人数、空组也显示，定版）；无分组归「未分组」
  // （新建默认无分组，不预选任何组），未分组/示例排末尾；无人未分组时不显示该段。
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

  const groups = useMemo(() => {
    const searching = query.trim().length > 0;
    return groupCounts
      .filter(([g]) => filterGroup == null || filterGroup === g)
      .map(([g]) => {
        const list = filtered
          .filter((f) => (f.groupName?.trim() || "未分组") === g)
          .sort((a, b) => displayName(a).localeCompare(displayName(b), "zh-Hans-CN"));
        return [g, list] as const;
      })
      .filter(([, list]) => !searching || list.length > 0);
  }, [groupCounts, filtered, filterGroup, query]);

  // 筛选的分组消失（人全移走且未登记）→ 回「全部」
  useEffect(() => {
    if (filterGroup != null && !groupCounts.some(([g]) => g === filterGroup)) setFilterGroup(null);
  }, [filterGroup, groupCounts]);

  // 字母索引全表：含 O（欧/区姓）与 #（数字/无拼音归 #）；无 I/U/V 拼音首字母位
  const letters = useMemo(() => [..."ABCDEFGHJKLMNOPQRSTWXYZ".split(""), "#"], []);

  // 字母索引跳首个（批次C）：按当前展示顺序，每字母只锚定第一位朋友
  // （旧实现 ref 回调逐个覆盖，跳到的是同字母最后一位）。
  const firstIdByLetter = useMemo(() => {
    const map = new Map<string, string>();
    for (const [group, list] of groups) {
      if (collapsed.has(group)) continue; // 折叠组不渲染，不参与锚定
      for (const f of list) {
        const letter = indexLetterOf(displayName(f));
        if (!map.has(letter)) map.set(letter, f.id);
      }
    }
    return map;
  }, [groups, collapsed]);

  const jumpTo = (letter: string) => {
    if (letter === "↑") {
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    // 本字母无人时跳到其后第一个有人的字母（无则不跳，不误滚到底）
    const order = letters;
    const from = order.indexOf(letter);
    for (let i = from; i < order.length; i += 1) {
      const el = anchors.current.get(order[i]);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
  };

  // 长按导出数据（定版）：单朋友 .xuyu 包（全范围、不加密、不含 API Key）
  const [exportingId, setExportingId] = useState<string | null>(null);
  const exportFriendData = async (f: FriendListItem) => {
    if (exportingId) return;
    setExportingId(f.id);
    try {
      const res = await m9Api.friendPackExport(
        f.id,
        { persona: true, chat: true, memories: true, moments: true },
        null,
        "xuyu",
      );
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

  // 管理分组新增（定版：新增后 chip 与分组段立即出现，空组也显示）
  const [newGroupName, setNewGroupName] = useState("");
  const [groupAddBusy, setGroupAddBusy] = useState(false);
  const [groupOpBusy, setGroupOpBusy] = useState(false);
  const addGroup = async () => {
    const name = newGroupName.trim();
    if (!name || groupAddBusy) return;
    if (name === "全部") {
      setToast("「全部」是筛选名，不能作分组名");
      return;
    }
    if (knownGroups.includes(name)) {
      setToast("这个分组已存在");
      return;
    }
    setGroupAddBusy(true);
    try {
      await m9Api.groupEnsure(name);
      setNewGroupName("");
      setToast(`已添加分组「${name}」，通讯录筛选与分组段已同步`);
      void reload();
    } catch {
      setToast("新增分组没成功，再试一次");
    } finally {
      setGroupAddBusy(false);
    }
  };

  return (
    <>
            <div
        className="page-scroll contacts-scroll"
        ref={scrollRef}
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
              className="icon-button"
              aria-label="添加朋友"
              data-testid="contacts-plus"
              onClick={() => setPlusOpen(true)}
            >
              <Icon name="plus" size={22} />
              </button>
            </>
          }
        >
          <div className="search-box" role="search">
            <Icon name="search" size={16} />
            <input
              className="search-box__input"
              type="text"
              placeholder="搜索网名或备注"
              aria-label="搜索朋友"
              data-testid="contacts-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </PageHeader>
        {/* 分组筛选 chip：只有「全部 + 各分组」带人数，无状态筛选（定版） */}
        {friends.length > 0 ? (
          <>
            <div className="contacts-filter" role="group" aria-label="按分组筛选" data-testid="contacts-filter">
              <button
                type="button"
                className={`friend-chip ${filterGroup == null ? "friend-chip--active" : ""}`}
                aria-pressed={filterGroup == null}
                data-testid="contacts-filter-all"
                onClick={() => setFilterGroup(null)}
              >
                全部
              </button>
              {groupCounts.map(([g, count]) => (
                <button
                  key={g}
                  type="button"
                  className={`friend-chip ${filterGroup === g ? "friend-chip--active" : ""}`}
                  aria-pressed={filterGroup === g}
                  data-testid={`contacts-filter-${g}`}
                  onClick={() => setFilterGroup(filterGroup === g ? null : g)}
                >
                  <span className="friend-chip__label">{g}</span>
                  {count > 0 ? <span className="friend-chip__count">{count}</span> : null}
                </button>
              ))}
            </div>
            <div className="contacts-manage-row">
              <button
                type="button"
                className="contacts-manage-btn"
                data-testid="contacts-manage-groups"
                onClick={() => setManageGroupsOpen(true)}
              >
                管理分组
              </button>
            </div>
          </>
        ) : null}

        {!loaded && friends.length === 0 ? (
          <TabSkeleton tab="contacts" />
        ) : loaded && loadError && friends.length === 0 ? (
          <div className="state-card" data-testid="contacts-load-error">
            <p className="state-card__title">通讯录没加载出来</p>
            <p className="state-card__hint">本地数据读取失败，点重试再试一次</p>
            <button type="button" className="primary-button" onClick={() => void reload()}>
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
              className="primary-button"
              onClick={() => navigate("/friend-new")}
              data-testid="contacts-empty-add"
            >
              新建朋友
            </button>
            {/* M4 审计⑥：空状态双按钮——导入入口直达 */}
            <button
              type="button"
              className="ghost-button"
              onClick={() => {
                navHint.friendPageTab = "import";
                navigate("/friend-new");
              }}
              data-testid="contacts-empty-import"
            >
              导入角色卡
            </button>
          </div>
        ) : query.trim() && groups.every(([, list]) => list.length === 0) ? (
          <div className="state-card" data-testid="contacts-search-empty">
            <p className="state-card__title">没有找到「{query.trim()}」</p>
            <p className="state-card__hint">{filterGroup ? "换个关键词，或切到「全部」分组" : "换个关键词试试"}</p>
            <button type="button" className="ghost-button" onClick={() => setQuery("")}>
              清除搜索
            </button>
          </div>
        ) : (
          <>
            {groups.map(([group, list]) => (
            <section key={group} className="contact-group" data-testid={`contact-group-${group}`}>
              <button
                type="button"
                className="contact-group__title"
                aria-expanded={!collapsed.has(group)}
                data-testid={`contact-group-toggle-${group}`}
                onClick={() =>
                  setCollapsed((prev) => {
                    const next = new Set(prev);
                    if (next.has(group)) next.delete(group);
                    else next.add(group);
                    return next;
                  })
                }
              >
                {group} · {groupCounts.find(([g]) => g === group)?.[1] ?? list.length}
              </button>
              {!collapsed.has(group) && list.length === 0 ? (
                <p className="contact-group__empty" data-testid={`contact-group-empty-${group}`}>
                  这个分组还没有朋友
                  <br />
                  在朋友详情点「分组」即可移入
                </p>
              ) : null}
              {collapsed.has(group)
                ? null
                : list.map((f) => {
                const resting = isResting(f.id, { wakeStart: f.wakeStart, wakeEnd: f.wakeEnd });
                return (
                  <div key={f.id}>
                    {firstIdByLetter.get(indexLetterOf(displayName(f))) === f.id ? (
                      <div
                        className="alpha-anchor"
                        ref={(el) => {
                          if (el) anchors.current.set(indexLetterOf(displayName(f)), el);
                          else anchors.current.delete(indexLetterOf(displayName(f)));
                        }}
                      />
                    ) : null}
                    <LongPressable
                      className="friend-row"
                      testId={`contacts-friend-${f.id}`}
                      ariaLabel={displayName(f)}
                      onClick={() => navigate(`/friend/${f.id}`)}
                      onLongPress={() => setActionFor(f)}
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
                      {/* UI 重做轮 M6U-B：长按菜单的点按替代入口（触控 ≥44dp） */}
                      <button
                        type="button"
                        className="icon-button row-more"
                        aria-label="朋友操作"
                        data-testid={`contacts-more-${f.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionFor(f);
                        }}
                      >
                        <Icon name="more-horizontal" size={18} />
                      </button>
                    </LongPressable>
                  </div>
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

      {plusOpen ? <PlusSheet testPrefix="contacts" onClose={() => setPlusOpen(false)} /> : null}

      {/* 字母索引条（02 P02-C） */}
      {friends.length > 0 ? (
        <div className="alpha-index" data-testid="contacts-alpha-index">
          {letters.map((l) => (
            <button type="button" key={l} className="alpha-index__item" aria-label={l === "#" ? "跳到其他开头" : `跳到 ${l} 开头`} onClick={() => jumpTo(l)}>
              {l}
            </button>
          ))}
        </div>
      ) : null}

      {actionFor ? (
        <Sheet onClose={() => setActionFor(null)} testId="contacts-action-sheet" title={<>{displayName(actionFor)}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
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
                className="ghost-button"
                onClick={() => {
                  navigate(`/friend-edit/${actionFor.id}`);
                  setActionFor(null);
                }}
                data-testid="contacts-action-edit"
              >
                <Icon name="pencil" size={19} />
                编辑朋友
              </button>
              <button
                type="button"
                className="ghost-button"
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
                className="ghost-button"
                data-testid="contacts-action-export-data"
                disabled={exportingId === actionFor.id}
                onClick={() => {
                  const f = actionFor;
                  setActionFor(null);
                  void exportFriendData(f);
                }}
              >
                <Icon name="download" size={19} />
                {exportingId === actionFor.id ? "导出中…" : "导出数据"}
                <small className="menu-item__hint">只导出这位朋友：人设 / 聊天 / 记忆 / 动态</small>
              </button>
              <button
                type="button"
                className="ghost-button"
                aria-pressed={pinnedIds.has(actionFor.id)}
                data-testid="contacts-action-pin"
                onClick={() => {
                  if (pinBusy.current) return;
                  pinBusy.current = true;
                  const f = actionFor;
                  const next = !pinnedIds.has(f.id);
                  setActionFor(null);
                  void socialApi
                    .conversationSetFlags(f.id, next, null)
                    .then(() => {
                      setPinnedIds((prev) => {
                        const set = new Set(prev);
                        if (next) set.add(f.id);
                        else set.delete(f.id);
                        return set;
                      });
                      setToast(next ? "已置顶会话" : "已取消置顶");
                    })
                    .catch(() => setToast("置顶没成功，再试一次"))
                    .finally(() => {
                      pinBusy.current = false;
                    });
                }}
              >
                <Icon name="arrow-up" size={19} />
                {pinnedIds.has(actionFor.id) ? "取消置顶" : "置顶会话"}
              </button>
              <button
                type="button"
                className="ghost-button"
                onClick={() => {
                  navigate(`/friend/${actionFor.id}`);
                  setActionFor(null);
                }}
                data-testid="contacts-action-detail"
              >
                <Icon name="user" size={19} />
                查看朋友详情
              </button>
              <button
                type="button"
                className="danger-button"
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
              <button type="button" className="ghost-button" data-testid="contacts-delete-export-first" disabled={deleting}
                onClick={() => { const f = confirmDelete; setConfirmDelete(null); void exportFriendData(f); }}>
                先导出他的数据
              </button>
              <button type="button" className="ghost-button" data-testid="contacts-delete-cancel" disabled={deleting}
                onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={deleting}
                data-testid="contacts-delete-confirm"
                onClick={async () => {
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
                }}
              >
                {deleting ? "删除中…" : "确认删除"}
              </button>
            </div>
        </Sheet>
      ) : null}
      {toast ? (
        <div className="toast" role="status" data-testid="contacts-toast">
          {toast}
        </div>
      ) : null}
      {manageGroupsOpen ? (
        <Sheet onClose={() => { setManageGroupsOpen(false); setRenameFor(null); }} testId="contacts-manage-groups-sheet" closeDisabled={groupOpBusy || groupAddBusy} title={<>管理分组</>}>
            {/* M9⑧：分组管理（改名 / 删除）——空组也在，删除不删朋友只清归属 */}
            <div className="group-manage" data-testid="contacts-group-manage">
              {knownGroups.length === 0 ? <p className="hint-line">还没有分组，在下方添加第一个。</p> : null}
              {knownGroups.map((g) => (
                <div className="group-manage__row" key={g}>
                  {renameFor === g ? (
                    <>
                      <input className="text-input" data-testid="contacts-group-rename-input" aria-label="分组名称" value={renameText} maxLength={8}
                        onChange={(e) => setRenameText(e.target.value)} />
                      <button type="button" className="ghost-button" data-testid="contacts-group-rename-ok"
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
                      <button type="button" className="ghost-button" onClick={() => setRenameFor(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <span className="group-manage__name">{g}</span>
                      <span className="group-manage__count">{groupCounts.find(([name]) => name === g)?.[1] ?? 0} 位朋友</span>
                      <button type="button" className="ghost-button" data-testid="contacts-group-rename"
                        onClick={() => { setRenameFor(g); setRenameText(g); }}>改名</button>
                      <button type="button" className="danger-button" data-testid="contacts-group-delete" disabled={groupOpBusy}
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
            <div className="group-add-row">
              <input
                className="text-input"
                placeholder="新分组名"
                aria-label="新分组名"
                data-testid="contacts-group-add-input"
                maxLength={8}
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void addGroup(); }}
              />
              <button
                type="button"
                className="ghost-button"
                data-testid="contacts-group-add"
                disabled={groupAddBusy || !newGroupName.trim()}
                onClick={() => void addGroup()}
              >
                {groupAddBusy ? "添加中…" : "添加"}
              </button>
            </div>
            <p className="hint-line">分组只在本机整理联系人；新增后通讯录筛选与分组段立即出现（空组也显示），删分组不删朋友，朋友回到未分组。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={groupOpBusy || groupAddBusy} onClick={() => { setManageGroupsOpen(false); setRenameFor(null); }}>
                完成
              </button>
            </div>
        </Sheet>
      ) : null}
      {moveFor ? (
        <Sheet onClose={() => { setMoveFor(null); setRenameFor(null); }} testId="contacts-move-group-sheet" closeDisabled={moveBusy || groupOpBusy} title={<>为{displayName(moveFor)}设置分组</>}>
            <div className="group-chip-row" role="group" aria-label="选择分组">
              {groupCounts.map(([g, count]) => (
                <button
                  key={g}
                  type="button"
                  className={`friend-chip ${(g === "未分组" ? moveGroup === "" || moveGroup === g : moveGroup === g) ? "friend-chip--active" : ""}`}
                  aria-pressed={g === "未分组" ? moveGroup === "" || moveGroup === g : moveGroup === g}
                  data-testid={`contacts-move-chip-${g}`}
                  onClick={() => setMoveGroup(g === "未分组" ? "" : g)}
                >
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
            {/* M9⑧：分组管理（改名 / 删除）——空组也在，删除不删朋友只清归属 */}
            <div className="group-manage" data-testid="contacts-group-manage">
              {knownGroups.map((g) => (
                <div className="group-manage__row" key={g}>
                  {renameFor === g ? (
                    <>
                      <input className="text-input" data-testid="contacts-group-rename-input" aria-label="分组名称" value={renameText} maxLength={8}
                        onChange={(e) => setRenameText(e.target.value)} />
                      <button type="button" className="ghost-button" data-testid="contacts-group-rename-ok"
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
                      <button type="button" className="ghost-button" onClick={() => setRenameFor(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <span className="group-manage__name">{g}</span>
                      <span className="group-manage__count">{groupCounts.find(([name]) => name === g)?.[1] ?? 0} 位朋友</span>
                      <button type="button" className="ghost-button" data-testid="contacts-group-rename"
                        onClick={() => { setRenameFor(g); setRenameText(g); }}>改名</button>
                      <button type="button" className="danger-button" data-testid="contacts-group-delete" disabled={groupOpBusy}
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
              <button type="button" className="ghost-button" disabled={moveBusy} onClick={() => { setMoveFor(null); setRenameFor(null); }}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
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

// ---------------------------------------------------------------------------
// 动态微信式条目（1.0.14 B 组）：左头像 40 圆角、昵称蓝灰、内容、图片网格、
// 底部时间左 + 右侧「··」浅灰小按钮；点「··」左侧滑出深色浮动条「♡赞|💬评论」；
// 互动区浅灰圆角（点赞行 + 评论行）。详情页在 MomentPages 同构复刻（懒加载
// chunk 边界：二级页不 import TabPages，避免把 Tab 包拖进二级 chunk）。
// 后端：moment_social 回 likers 真名名单，comment 带 reply_to 回复对象
// （1.0.14 补齐，迁移 0007）；旧数据无回复对象按普通评论显示。
// ---------------------------------------------------------------------------

const MOMENT_EMOJIS = ["😀","😂","😊","😍","😘","😎","😢","😭","😡","👍","👏","🙏","💪","❤️","🎉","🌹","☀️","🌙","🍻","☕","🐱","🐶","🌸","🍀"] as const;

function momentLikerText(social: MomentSocialView | undefined, meName: string): string | null {
  // 1.0.14：后端 likers 真名名单（备注优先）；旧后端无名单时回退计数文案。
  const likers = social?.likers ?? [];
  if (likers.length > 0) {
    return likers.map((l) => (l.kind === "me" ? meName : l.name)).join("，");
  }
  const count = social?.likeCount ?? 0;
  if (count <= 0) return null;
  if (social?.likedByMe) return count > 1 ? `${meName} 等${count}人` : meName;
  return `${count}人点赞`;
}

/** 点哪条评论回复哪条：回复对象标识+显示名，随评论落库（reply_to）。 */
function replyTargetOf(c: MomentCommentView, name: string): MomentReplyTo {
  return { kind: c.authorKind, friendId: c.authorFriendId, name };
}

function MomentInteract({
  momentId, social, comments, meName, authorNameOf, onReply, testIdPrefix,
}: {
  momentId: string;
  social: MomentSocialView | undefined;
  comments: MomentCommentView[];
  meName: string;
  authorNameOf: (c: MomentCommentView) => string;
  onReply: (c: MomentCommentView) => void;
  testIdPrefix: string;
}) {
  const likers = momentLikerText(social, meName);
  if (!likers && comments.length === 0) return null;
  return (
    <div className="moment-interact" data-testid={`${testIdPrefix}-interact-${momentId}`}
      onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
      {likers ? (
        <p className="moment-interact__likes" data-testid={`${testIdPrefix}-likes-${momentId}`}>
          <span className="moment-interact__heart" aria-hidden="true">♡</span>
          <span className="moment-interact__likers">{likers}</span>
        </p>
      ) : null}
      {likers && comments.length > 0 ? <div className="moment-interact__divider" aria-hidden="true" /> : null}
      {comments.map((c) => {
        const name = authorNameOf(c);
        return (
          <button key={c.id} type="button" className="moment-interact__comment"
            data-testid={`${testIdPrefix}-comment-${c.id}`}
            aria-label={`回复 ${name} 的评论`}
            onClick={() => onReply(c)}>
            <span className="moment-interact__cname">{name}</span>
            {c.replyToName ? (
              <>
                <span className="moment-interact__ctext"> 回复 </span>
                <span className="moment-interact__cname">{c.replyToName}</span>
              </>
            ) : null}
            <span className="moment-interact__ctext">: {c.content}</span>
          </button>
        );
      })}
    </div>
  );
}

function MomentFeedItem({
  m, authorName, meName, social, comments, likeBusy, actionOpen,
  onToggleAction, onCloseAction, onOpenDetail, onLongPress, onPreview,
  onToggleLike, onComment, onReply, authorNameOf,
}: {
  m: MomentRow;
  authorName: string;
  meName: string;
  social: MomentSocialView | undefined;
  comments: MomentCommentView[];
  likeBusy: boolean;
  actionOpen: boolean;
  onToggleAction: () => void;
  onCloseAction: () => void;
  onOpenDetail: () => void;
  onLongPress: () => void;
  onPreview: (index: number) => void;
  onToggleLike: () => void;
  onComment: () => void;
  onReply: (c: MomentCommentView) => void;
  authorNameOf: (c: MomentCommentView) => string;
}) {
  const images = m.thumbs.length ? m.thumbs : m.images;
  const liked = !!social?.likedByMe;
  return (
    <LongPressable
      className="moment-card"
      testId={`moment-${m.id}`}
      nested
      onClick={() => { if (actionOpen) onCloseAction(); else onOpenDetail(); }}
      onLongPress={onLongPress}
    >
      <Avatar src={m.authorAvatar} name={m.authorName} size={40} />
      <div className="moment-card__body">
        <p className="moment-card__name">{authorName}</p>
        {m.content ? <p className="moment-card__text">{m.content}</p> : null}
        {images.length > 0 ? (
          <div className={`moment-grid moment-grid--${Math.min(images.length, 9)}`}>
            {images.slice(0, 9).map((img, i) => (
              <button
                key={`img-${i}-${img.slice(0, 32)}`}
                type="button"
                className="moment-grid__imgbtn"
                aria-label={`查看第 ${i + 1} 张图片`}
                data-testid={`moment-img-${m.id}-${i}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); onPreview(i); }}
              >
                <img src={img} alt="" className="moment-grid__img" onError={hideBrokenImg} />
              </button>
            ))}
          </div>
        ) : null}
        <div className="moment-card__foot">
          <span className="moment-card__time">{fmtWhen(m.createdAt)}</span>
          {m.location ? <span className="moment-card__location">{m.location}</span> : null}
          {m.visibility === "private" ? <span className="moment-card__private">仅自己</span> : null}
          <span className="moment-card__actions">
            {actionOpen ? (
              <span className="moment-actionbar" data-testid={`moment-actionbar-${m.id}`}
                onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                <button type="button" className="moment-actionbar__btn moment-actionbar__btn--like"
                  data-testid={`moment-like-${m.id}`}
                  aria-pressed={liked}
                  disabled={likeBusy}
                  onClick={onToggleLike}>
                  <span aria-hidden="true">♡</span>{liked ? "取消" : "赞"}
                </button>
                <span className="moment-actionbar__sep" aria-hidden="true" />
                <button type="button" className="moment-actionbar__btn"
                  data-testid={`moment-comment-btn-${m.id}`}
                  onClick={onComment}>
                  <span aria-hidden="true">💬</span>评论
                </button>
              </span>
            ) : null}
            <button
              type="button"
              className="moment-card__dots"
              aria-label="点赞或评论"
              aria-expanded={actionOpen}
              data-testid={`moment-dots-${m.id}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); onToggleAction(); }}
            >
              <span aria-hidden="true">··</span>
            </button>
          </span>
        </div>
        <MomentInteract
          momentId={m.id}
          social={social}
          comments={comments}
          meName={meName}
          authorNameOf={authorNameOf}
          onReply={onReply}
          testIdPrefix="moment"
        />
      </div>
    </LongPressable>
  );
}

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
  // 1.0.12：换封面/默认默认不常驻，点封面才进编辑态（再点收起）
  const [coverEditing, setCoverEditing] = useState(false);
  const [coverCropFile, setCoverCropFile] = useState<File | null>(null);
  const [loadMoreBusy, setLoadMoreBusy] = useState(false);
  const coverInputRef = useRef<HTMLInputElement>(null);
  // 集成轮：信息流点赞（后端真数据）/ 图片预览 / 减少这类动态过滤，与 MomentPages 同源
  const [socials, setSocials] = useState<Map<string, MomentSocialView>>(new Map());
  const [commentsMap, setCommentsMap] = useState<Map<string, MomentCommentView[]>>(new Map());
  const [preview, setPreview] = useState<{ images: string[]; index: number } | null>(null);
  const [reduced, setReduced] = useState<string[]>(() => reducedAuthors());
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

  /** 封面持久化：settings 表（随备份）+ localStorage 镜像；空串 = 恢复默认渐变。 */
  const persistCover = async (dataUrl: string | null) => {
    setCover(dataUrl);
    try {
      if (dataUrl) localStorage.setItem(SETTING_KEYS.momentsCover, dataUrl);
      else localStorage.removeItem(SETTING_KEYS.momentsCover);
    } catch { /* 配额不足时以 settings 表为准 */ }
    try {
      await api.settingSet(SETTING_KEYS.momentsCover, dataUrl ?? "");
      setToast(dataUrl ? "封面已更新" : "已恢复默认封面");
    } catch {
      setToast("封面已在本机保存，写入资料库失败");
    }
  };

  useEffect(() => {
    if (active) {
      setReduced(reducedAuthors());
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
              className="icon-button"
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
          className={`moments-cover${coverEditing ? " moments-cover--editing" : ""}`}
          data-testid="moments-cover"
          role="button"
          tabIndex={0}
          aria-label={coverEditing ? "收起封面编辑" : "点按编辑动态封面"}
          aria-expanded={coverEditing}
          onClick={() => setCoverEditing((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setCoverEditing((v) => !v); }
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
          {coverEditing ? (
          <div className="moments-cover__actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="moments-cover__action"
              data-testid="moments-cover-change"
              aria-label="更换动态封面背景"
              onClick={() => coverInputRef.current?.click()}
            >
              <Icon name="image-plus" size={14} />
              换封面
            </button>
            {cover ? (
              <button
                type="button"
                className="moments-cover__action"
                data-testid="moments-cover-reset"
                aria-label="恢复默认封面"
                onClick={() => void persistCover(null)}
              >
                <Icon name="rotate-ccw" size={14} />
                默认
              </button>
            ) : null}
          </div>
          ) : null}
          <input
            ref={coverInputRef}
            type="file"
            accept="image/*"
            aria-label="选择封面背景图片"
            hidden
            data-testid="moments-cover-input"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              e.target.value = "";
              if (f) setCoverCropFile(f);
            }}
          />
          <div className="moments-cover__who">
            <span className="moments-cover__name">{me?.name ?? "我"}</span>
            <span className="moments-cover__avatar">
              <Avatar src={me?.avatar ?? null} name={me?.name ?? "我"} size={64} />
            </span>
          </div>
        </div>
        {reduced.length > 0 ? (
          <div className="state-card" data-testid="moments-reduced-bar">
            <p className="state-card__hint">已减少 {reduced.length} 位作者的动态</p>
            <button
              type="button"
              className="ghost-button"
              data-testid="moments-reduced-restore"
              onClick={() => {
                clearReducedAuthors();
                setReduced([]);
                setToast("已恢复显示");
              }}
            >
              恢复显示
            </button>
          </div>
        ) : null}
        {!loaded && moments.length === 0 ? (
          <TabSkeleton tab="moments" rows={4} />
        ) : loaded && loadError && moments.length === 0 ? (
          <div className="state-card" data-testid="moments-load-error">
            <p className="state-card__title">动态没加载出来</p>
            <p className="state-card__hint">本地数据读取失败，点重试再试一次</p>
            <button type="button" className="primary-button" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : loaded && moments.filter((m) => !reduced.includes(momentAuthorKey(m))).length === 0 ? (
          <div className="state-card" data-testid="moments-empty">
            <Icon name="image" size={30} />
            <p>{moments.length > 0 ? "这类动态已减少" : "还没有动态"}</p>
            <p className="state-card__hint">{moments.length > 0 ? "点上方「恢复显示」可以看回来" : "记录一段日常，或替朋友发条动态"}</p>
            <button
              type="button"
              className="primary-button"
              onClick={() => navigate("/moment-publish")}
              data-testid="moments-empty-publish"
            >
              发布动态
            </button>
          </div>
        ) : (
          <div className="moment-list" data-testid="moment-list">
            {moments.filter((m) => !reduced.includes(momentAuthorKey(m))).map((m) => (
              <MomentFeedItem
                key={m.id}
                m={m}
                authorName={m.authorFriendId ? displayName(authorMap.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName}
                meName={me?.name ?? "我"}
                social={socials.get(m.id)}
                comments={commentsMap.get(m.id) ?? []}
                likeBusy={likeBusy === m.id}
                actionOpen={actionFor === m.id}
                onToggleAction={() => setActionFor((v) => (v === m.id ? null : m.id))}
                onCloseAction={() => setActionFor(null)}
                onOpenDetail={() => navigate(`/moment/${m.id}`)}
                onLongPress={() => setMenuFor(m)}
                onPreview={(index) => setPreview({ images: m.images.length ? m.images : m.thumbs, index })}
                onToggleLike={() => toggleLike(m)}
                onComment={() => openComment(m.id)}
                onReply={(c) => openComment(m.id, replyTargetOf(c, commentAuthorName(c)))}
                authorNameOf={commentAuthorName}
              />
            ))}
            {moments.length >= 50 ? (
              <button
                type="button"
                className="ghost-button conv-loadmore"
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
        <div className="moment-commentbar" data-testid="moment-commentbar">
          {emojiOpen ? (
            <div className="moment-commentbar__emojis" data-testid="moment-commentbar-emojis">
              {MOMENT_EMOJIS.map((e) => (
                <button key={e} type="button" className="moment-commentbar__emoji"
                  aria-label={`插入表情 ${e}`}
                  onClick={() => { setCommentText((t) => (t + e).slice(0, 200)); commentInputRef.current?.focus(); }}>
                  {e}
                </button>
              ))}
            </div>
          ) : null}
          <div className="moment-commentbar__row">
            <input
              ref={commentInputRef}
              className="moment-commentbar__input"
              data-testid="moment-comment-input"
              aria-label={commentTarget.replyName ? `回复 ${commentTarget.replyName}` : "评论"}
              placeholder={commentTarget.replyName ? `回复 ${commentTarget.replyName}` : "评论"}
              value={commentText}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => setCommentText(e.target.value)}
              onFocus={() => window.setTimeout(() => scrollMomentIntoView(commentTarget.id), 320)}
              onKeyDown={(e) => { if (e.key === "Enter") sendComment(); }}
            />
            <button type="button" className="moment-commentbar__icon"
              aria-label="表情" aria-expanded={emojiOpen}
              data-testid="moment-comment-emoji"
              onClick={() => setEmojiOpen((v) => !v)}>
              <span aria-hidden="true">😊</span>
            </button>
            <button type="button" className="moment-commentbar__send"
              data-testid="moment-comment-send"
              disabled={!commentText.trim() || commentBusy}
              onClick={sendComment}>
              {commentBusy ? "发送中" : "发送"}
            </button>
            <button type="button" className="moment-commentbar__close"
              aria-label="关闭评论输入"
              data-testid="moment-comment-close"
              onClick={() => { setCommentTarget(null); setEmojiOpen(false); }}>
              ✕
            </button>
          </div>
        </div>
      ) : null}
      {menuFor ? (
        <Sheet onClose={() => setMenuFor(null)} testId="moment-menu" title={<>动态操作</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="moment-menu-copy"
                onClick={() => {
                  const text = menuFor.content;
                  setMenuFor(null);
                  if (!text) {
                    setToast("这条动态没有文字可复制");
                    return;
                  }
                  if (!navigator.clipboard) {
                    setToast("这台设备不支持复制");
                    return;
                  }
                  void navigator.clipboard.writeText(text).then(
                    () => setToast("已复制动态文字"),
                    () => setToast("复制没成功，再试一次"),
                  );
                }}
              >
                <Icon name="copy" size={18} /> 复制文字
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="moment-menu-reduce"
                onClick={() => {
                  reduceAuthor(momentAuthorKey(menuFor));
                  setReduced(reducedAuthors());
                  setMenuFor(null);
                  setToast("已减少这类动态");
                }}
              >
                <Icon name="eye-off" size={18} /> 减少这类动态
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="moment-menu-delete"
                onClick={() => {
                  setConfirmDelete(menuFor);
                  setMenuFor(null);
                }}
              >
                <Icon name="trash" size={18} /> 删除这条动态
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} closeOnMask={false} closeDisabled={deleteBusy} title={<>删除这条动态？</>}>
            <p className="form-error">删除后不可恢复。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={deleteBusy} onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={deleteBusy}
                data-testid="moment-delete-confirm"
                onClick={() => {
                  if (deleteBusy) return;
                  const target = confirmDelete;
                  setDeleteBusy(true);
                  void socialApi
                    .momentDelete(target.id)
                    .then(() => { setConfirmDelete(null); reload(); })
                    .catch(() => setToast("删除没成功，再试一次"))
                    .finally(() => setDeleteBusy(false));
                }}
              >
                {deleteBusy ? "删除中…" : "确认删除"}
              </button>
            </div>
        </Sheet>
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
      {coverCropFile ? (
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
    case "P10":
      return (<svg {...common}><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none" /></svg>);
    case "P13":
      return (<svg {...common}><path d="M12 4v11M7.5 11 12 15.5 16.5 11M4.5 19.5h15" /></svg>);
    case "P14":
      return (<svg {...common}><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" /></svg>);
    case "P15":
      return (<svg {...common}><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5" /><circle cx="12" cy="8" r=".6" fill="currentColor" /></svg>);
    default:
      return (<svg {...common}><path d="M5 4h14M5 9h14M5 14h9M5 19h6" /></svg>);
  }
}

const ME_ENTRIES: ReadonlyArray<{
  path: string;
  pageId: string;
  title: string;
  icon: "palette" | "puzzle" | "server" | "database" | "settings" | "info" | "image" | "user";
  testId?: string;
  /** 里程碑标注：未实现的占位页标注所属里程碑（M3 审计⑫）；本轮实现的不标注 */
  badge?: string;
}> = [
  { path: "/moment-list/me", pageId: "P03M", title: "我的动态", icon: "image", testId: "me-moments-entry" },
  { path: "/model-service", pageId: "P12", title: "模型服务", icon: "server" },
  { path: "/plugins", pageId: "P11", title: "插件中心", icon: "puzzle" },
  { path: "/appearance", pageId: "P10", title: "主题外观", icon: "palette" },
  { path: "/backup", pageId: "P13", title: "数据备份", icon: "database", badge: "" },
  { path: "/settings", pageId: "P14", title: "设置", icon: "settings" },
  { path: "/about", pageId: "P15", title: "关于", icon: "info" },
];

function MeTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "me";
  const [profile, setProfile] = useState<MeProfile | null>(() => tabDataCache.me?.profile ?? null);
  const [stats, setStats] = useState<GlobalStats | null>(() => tabDataCache.me?.stats ?? null);
  const [statsError, setStatsError] = useState(false);
  // M9⑨：月度 Token 预算（80% 提醒）与本地占用（后端 settings / 文件系统统计）
  const [budget, setBudget] = useState<Awaited<ReturnType<typeof m9Api.tokenBudget>> | null>(null);
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof m9Api.localUsage>> | null>(null);
  const [budgetText, setBudgetText] = useState("");
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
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
    m9Api.tokenBudget().then((b) => { setBudget(b); setBudgetText(b.monthlyBudget > 0 ? String(b.monthlyBudget) : ""); }).catch(() => undefined);
    m9Api.localUsage().then(setUsage).catch(() => undefined);
  }, [active]);
  const fmtNum = (n: number | undefined) => (n == null ? "—" : n.toLocaleString("zh-CN"));
  const fmtBytes = (bytes: number | undefined) => {
    if (bytes == null) return "—";
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };
  const monthUsed = budget?.monthUsed ?? stats?.monthTotalTokens;
  const monthlyBudget = budget?.monthlyBudget ?? 0;
  const budgetPct =
    monthlyBudget > 0 && monthUsed != null ? Math.min(100, Math.round((monthUsed / monthlyBudget) * 100)) : null;

  return (
    <>
            <div className="page-scroll" data-testid="scroll-me" data-scroll-key="me">
        <PageHeader title="我的" testId="header-me" right={<PluginSlot id="topbar.slot" />} />
        {!profile && !stats && !statsError ? (
          <TabSkeleton tab="me" rows={3} />
        ) : (
        <>
        <div
          className="profile-card"
          data-testid="me-profile"
          onClick={() => navigate("/me-edit")}
        >
          <Avatar src={profile?.avatar} name={profile?.name || "我"} size={60} />
          <div className="profile-card__text">
            <p className="profile-card__name">{profile?.name || "我"}</p>
            <p className="profile-card__sub">{profile?.signature || "这个人很酷，什么都没写"}</p>
          </div>
          <button
            type="button"
            className="profile-card__chev"
            aria-label="编辑资料"
            data-testid="me-edit-entry"
            onClick={(e) => {
              e.stopPropagation();
              navigate("/me-edit");
            }}
          >
            ›
          </button>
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
          {/* M9⑨：月度 Token 预算编辑（80% 提醒） */}
          <div className="token-card__budget-edit" data-testid="me-token-budget">
            <button
              type="button"
              className="token-card__budget-toggle"
              data-testid="me-budget-toggle"
              aria-expanded={budgetOpen}
              onClick={() => setBudgetOpen((v) => !v)}
            >
              {budgetOpen ? "收起预算设置" : "调整预算"}
            </button>
            {budgetOpen ? (
              <>
            {budget && budget.warn80 ? (
              <p className="form-error" role="alert" data-testid="me-budget-warn">
                本月已用 {budget.monthUsed.toLocaleString("zh-CN")} Token，超过预算的 80%。
              </p>
            ) : null}
            <div className="token-card__budget-row">
              <label className="field token-card__budget-field">
                <span className="field__label">月度 Token 预算（0 = 不限）</span>
                <input
                  className="field__input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={budgetText}
                  placeholder="月度预算（0 = 不限）"
                  aria-label="月度 Token 预算（0 = 不限）"
                  data-testid="me-budget-input"
                  onChange={(e) => setBudgetText(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="ghost-button token-card__budget-save"
                data-testid="me-budget-save"
                disabled={budgetSaving}
                onClick={() => {
                  if (budgetSaving) return;
                  setBudgetSaving(true);
                  const n = Math.max(0, Number(budgetText) || 0);
                  m9Api
                    .tokenBudgetSet(n)
                    .then(() => m9Api.tokenBudget())
                    .then((b) => {
                      setBudget(b);
                      setToast(n > 0 ? "预算已保存" : "已取消预算限制");
                    })
                    .catch(() => setToast("预算保存失败，再试一次"))
                    .finally(() => setBudgetSaving(false));
                }}
              >
                {budgetSaving ? "保存中…" : "保存预算"}
              </button>
            </div>
            <p className="token-card__hint">预算只存本机，超 80% 在本页提醒。</p>
              </>
            ) : null}
          </div>
        </section>
        </>
        )}

        <div className="entry-grid" data-testid="me-entry-grid" data-plugin-slot="me-entry-grid">
          {ME_ENTRIES.map((e) => (
            <button
              type="button"
              key={e.path}
              className="entry-grid__item"
              onClick={() => navigate(e.path)}
              data-testid={e.testId ?? `entry-${e.pageId.toLowerCase()}`}
            >
              <span className="entry-grid__iconbox">
                <EntryIcon pageId={e.pageId} />
              </span>
              <span>{e.title}</span>
              {e.badge ? <em className="entry-grid__badge">{e.badge}</em> : null}
            </button>
          ))}
        </div>

        {/* 插件宿主：我的页入口槽；标题/空态由 PluginSlot（A 组）决定，本处不留常驻标题 */}
        <PluginSlot id="mine.entries" />

        <section className="stats-section" data-testid="me-stats">
          <h3 className="section-title">数据概览（只在本机）</h3>
          <div className="stats-row">
            <div className="stats-cell">
              <span className="stats-cell__num">{fmtNum(stats?.friendCount)}</span>
              <span className="stats-cell__label">朋友</span>
            </div>
            <div className="stats-cell">
              <span className="stats-cell__num">{fmtNum(stats?.messageCount)}</span>
              <span className="stats-cell__label">消息</span>
            </div>
            <div className="stats-cell">
              <span className="stats-cell__num">{fmtNum(stats?.momentCount)}</span>
              <span className="stats-cell__label">动态</span>
            </div>
            <div className="stats-cell">
              <span className="stats-cell__num">{fmtBytes(usage?.totalBytes)}</span>
              <span className="stats-cell__label">本地占用</span>
            </div>
          </div>
        </section>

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
