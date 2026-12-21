import { Sheet } from "../components/Sheet";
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
import { navigate, useNav, type TabKey } from "../lib/router";
import { navHint } from "../lib/nav-hint";
import { isResting } from "../lib/presence";
import { displayName } from "../lib/display";
import { PluginSlot } from "../components/PluginSlot";

// ---------------------------------------------------------------------------
// 共用小组件
// ---------------------------------------------------------------------------

export function Avatar({ src, name, size = 44 }: { src?: string | null; name: string; size?: number }) {
  // UI 重做轮 M6U-B：图片 onError 兜底——加载失败降级为首字占位，不显破图
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    return (
      <img
        src={src}
        alt=""
        className="avatar"
        style={{ width: size, height: size }}
        onError={() => setBroken(true)}
      />
    );
  }
  const ch = name.trim().slice(0, 1) || "友";
  return (
    <span
      className="avatar avatar--placeholder"
      style={{ width: size, height: size, fontSize: size * 0.42 }}
      aria-hidden="true"
    >
      {ch}
    </span>
  );
}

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

// 摘要类型文案（M3 审计⑨）：图片/语音/表情/红包/转账按 kind 占位显示，
// 生成中显示「正在输入…」，失败显示「发送失败，点击重试」。
const PREVIEW_KINDS = ["[图片]", "[语音]", "[表情]", "[红包]", "[转账]", "[文件]", "[卡片]"];
function previewOf(c: ConversationOverview): string {
  if (c.draft) return c.draft;
  const raw = c.lastPreview ?? "";
  if (PREVIEW_KINDS.some((k) => raw.startsWith(k))) return raw;
  if (c.lastStatus === "typing" || c.lastStatus === "generating") return "正在输入…";
  if (c.lastStatus === "failed") return "发送失败，点击重试";
  return raw || "打个招呼吧";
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

function MessagesTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "messages";
  const [conversations, setConversations] = useState<ConversationOverview[]>([]);
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHits | null>(null);
  const [actionFor, setActionFor] = useState<ConversationOverview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ConversationOverview | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [modelHint, setModelHint] = useState(false);
  // 100 会话分页增量加载（M3 审计⑨）
  const CONV_PAGE = 100;
  const [convLimit, setConvLimit] = useState(CONV_PAGE);

  const reload = async () => {
    try {
      const [list, fl] = await Promise.all([socialApi.conversationList(), api.friendList()]);
      setConversations(list);
      setFriends(fl);
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    if (active) void reload();
    // 模型未配置提示条（P01）：一次配置后永久消失，可手动关闭一次。
    if (active) {
      void api.providerList().then((providers) => {
        let dismissed = false;
        try {
          dismissed = localStorage.getItem("xuyu.dismiss.modelHint") === "1";
        } catch {
          dismissed = false;
        }
        setModelHint(providers.length === 0 && !dismissed);
      }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    if (!searching || !query.trim()) {
      setHits(null);
      return;
    }
    const timer = setTimeout(() => {
      void socialApi
        .searchAll(query)
        .then(setHits)
        .catch(() => setHits(null));
    }, 250);
    return () => clearTimeout(timer);
  }, [query, searching]);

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
            onClick={() => navigate("/friend-new")}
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
      <PageHeader
        title="消息"
        testId="header-messages"
        right={
          <button
            type="button"
            className="icon-button"
            aria-label="更多入口"
            data-testid="messages-plus"
            onClick={() => setPlusOpen(true)}
          >
            <Icon name="plus" size={24} />
          </button>
        }
      >
        {modelHint ? (
          <div className="model-hint" data-testid="messages-model-hint">
            <span>还没配置模型，朋友暂时无法回复</span>
            <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/model-service")}>
              去配置
            </button>
            <button
              type="button"
              className="icon-button icon-button--sm"
              aria-label="关闭提示"
              data-testid="messages-model-hint-close"
              onClick={() => {
                setModelHint(false);
                try {
                  localStorage.setItem("xuyu.dismiss.modelHint", "1");
                } catch {
                  // 忽略
                }
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : null}
        <div className="search-box" role="search">
          <Icon name="search" size={18} />
          <input
            className="search-box__input"
            type="text"
            placeholder="搜索朋友或聊天记录"
            aria-label="搜索朋友或聊天记录"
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
      </PageHeader>

      <div className="page-scroll" data-testid="scroll-messages" data-scroll-key="messages">
        {searching ? (
          <div className="search-results" data-testid="search-results">
            {!query.trim() ? (
              <p className="placeholder-note">输入关键词，本地搜索朋友与聊天记录</p>
            ) : hits && hits.friends.length === 0 && hits.messages.length === 0 ? (
              <div className="state-card" data-testid="search-empty">
                <p>没有找到相关内容</p>
                <p className="state-card__hint">换个关键词试试</p>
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
                          <Avatar src={h.avatar} name={displayName(friends.find((f) => f.id === h.friendId) ?? { name: h.friendName })} size={36} />
                          <span className="search-hit__name">{displayName(friends.find((f) => f.id === h.friendId) ?? { name: h.friendName })}</span>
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
                              if (fid) {
                                // 审计⑨：点命中句定位到该消息（ChatPage 挂载时滚动+高亮）
                                navHint.chatAnchor = h.messageId ?? undefined;
                                navigate(`/chat/${fid}`);
                              }
                            });
                          }}
                        >
                          <Avatar src={h.avatar} name={displayName(friends.find((f) => f.id === h.friendId) ?? { name: h.friendName })} size={36} />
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
                </>
              )
            )}
          </div>
        ) : (
          <>
            {loaded && conversations.length === 0 ? renderEmpty() : null}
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
                          onClick: () => void socialApi.conversationMarkRead(c.friendId).then(reload),
                        },
                        {
                          label: c.muted ? "取消免打扰" : "免打扰",
                          testId: `conversation-swipe-mute-${c.friendId}`,
                          onClick: () => void socialApi.conversationSetFlags(c.friendId, null, !c.muted).then(reload),
                        },
                        {
                          label: "删除",
                          testId: `conversation-swipe-delete-${c.friendId}`,
                          danger: true,
                          onClick: () => setConfirmDelete(c),
                        },
                      ]}
                    >
                    <div
                      key={c.friendId}
                      className={`conversation-row ${c.pinned ? "conversation-row--pinned" : ""}`}
                      role="button"
                      tabIndex={0}
                      data-testid={`conversation-${c.friendId}`}
                      onClick={() => navigate(`/chat/${c.friendId}`)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") navigate(`/chat/${c.friendId}`);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setActionFor(c);
                      }}
                    >
                      <span className="conversation-row__avatarwrap">
                        <Avatar src={c.avatar} name={displayName(c)} />
                        {/* 状态只用绿/灰点（定版）：关作息恒绿；无可见状态文字，无障碍名保留 */}
                        <span
                          className={`status-dot ${resting ? "" : "status-dot--ok"}`}
                          data-testid={`conv-status-${c.friendId}`}
                          role="img"
                          aria-label={resting ? "休息中" : "在线"}
                        />
                      </span>
                      <span className="conversation-row__text">
                        <span className="conversation-row__top">
                          <span className="conversation-row__name">
                            {c.pinned ? <Icon name="pin" size={12} /> : null}
                            {displayName(c)}
                          </span>
                          <span className="conversation-row__time">{fmtWhen(c.lastMessageAt)}</span>
                        </span>
                        <span className="conversation-row__bottom">
                          <span className="conversation-row__preview">
                            {c.draft ? <em className="draft-flag">[草稿]</em> : null}
                            <span className={c.lastStatus === "failed" ? "preview-failed" : ""}>{previewOf(c)}</span>
                          </span>
                          {c.muted ? (
                            <Icon name="bell-off" size={13} />
                          ) : c.unread > 0 ? (
                            <span className="unread-badge" data-testid={`unread-${c.friendId}`}>
                              {c.unread > 99 ? "99+" : c.unread}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="会话操作"
                        data-testid={`conversation-more-${c.friendId}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionFor(c);
                        }}
                      >
                        <Icon name="more-horizontal" size={18} />
                      </button>
                    </div>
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

      {plusOpen ? (
        <Sheet onClose={() => setPlusOpen(false)} testId="messages-plus-sheet" title={<>新建</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="primary-button"
                data-testid="messages-plus-new-friend"
                onClick={() => {
                  setPlusOpen(false);
                  navigate("/friend-new");
                }}
              >
                新建朋友
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="messages-plus-import-card"
                onClick={() => {
                  setPlusOpen(false);
                  // 审计⑨：导入与新建路由区分——导入直达角色卡导入面板
                  navHint.friendPageTab = "import";
                  navigate("/friend-new");
                }}
              >
                导入角色卡
              </button>
              <button type="button" className="ghost-button" onClick={() => setPlusOpen(false)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {actionFor ? (
        <Sheet onClose={() => setActionFor(null)} testId="conversation-action-sheet" title={<>{displayName(actionFor)}</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="conversation-action-read"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi.conversationMarkRead(c.friendId).then(reload);
                }}
              >
                标为已读
              </button>
              <button
                type="button"
                className="ghost-button"
                data-testid="conversation-action-pin"
                onClick={() => {
                  const c = actionFor;
                  setActionFor(null);
                  void socialApi
                    .conversationSetFlags(c.friendId, !c.pinned, null)
                    .then(reload);
                }}
              >
                {actionFor.pinned ? "取消置顶" : "置顶"}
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
                    .then(reload);
                }}
              >
                {actionFor.muted ? "取消免打扰" : "免打扰"}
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
                删除会话
              </button>
              <button type="button" className="ghost-button" onClick={() => setActionFor(null)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} testId="conversation-delete-dialog" closeOnMask={false} title={<>删除与「{displayName(confirmDelete)}」的会话？</>}>
            <p className="form-error">只删除聊天记录，朋友与记忆保留。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="conversation-delete-confirm"
                onClick={() => {
                  const c = confirmDelete;
                  setConfirmDelete(null);
                  void socialApi.conversationDelete(c.friendId).then(reload);
                }}
              >
                确认删除
              </button>
            </div>
        </Sheet>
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

function ContactsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "contacts";
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [actionFor, setActionFor] = useState<FriendListItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<FriendListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 审计⑩：搜索框（名字/备注/标签）+ 长按移动分组
  const [query, setQuery] = useState("");
  const [moveFor, setMoveFor] = useState<FriendListItem | null>(null);
  const [moveGroup, setMoveGroup] = useState("");
  // 审计⑪：长按弹菜单后抑制随之而来的 click，避免误导航。
  const suppressClickUntil = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchors = useRef<Map<string, HTMLDivElement>>(new Map());

  const reload = () => api.friendList().then(setFriends).catch(() => undefined);

  useEffect(() => {
    if (active) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // 审计⑩：搜索过滤（名字/备注/签名/标签，纯本地）
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter((f) =>
      [f.name, f.remark ?? "", f.signature ?? "", f.tags ?? ""].join(" ").toLowerCase().includes(q),
    );
  }, [friends, query]);

  // 分组：自定义分组（groupName），示例组固定在末尾（02 D7A）。
  const groups = useMemo(() => {
    const map = new Map<string, FriendListItem[]>();
    for (const f of filtered) {
      const g = f.groupName?.trim() || "我的朋友";
      const list = map.get(g) ?? [];
      list.push(f);
      map.set(g, list);
    }
    const entries = [...map.entries()].map(([g, list]) => {
      list.sort((a, b) => displayName(a).localeCompare(displayName(b), "zh-Hans-CN"));
      return [g, list] as const;
    });
    entries.sort((a, b) => {
      const aSample = a[0] === "示例" ? 1 : 0;
      const bSample = b[0] === "示例" ? 1 : 0;
      return aSample - bSample;
    });
    return entries;
  }, [filtered]);

  const letters = useMemo(() => {
    const set = new Set<string>();
    for (const f of filtered) set.add(indexLetterOf(displayName(f)));
    return ["↑", ...[...set].sort(), "#"].filter((v, i, arr) => arr.indexOf(v) === i);
  }, [filtered]);

  const jumpTo = (letter: string) => {
    if (letter === "↑") {
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const key = letter === "#" ? "#" : letter;
    const el = anchors.current.get(key);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <>
      <PageHeader
        title="通讯录"
        testId="header-contacts"
        right={
          <button
            type="button"
            className="icon-button"
            aria-label="新建朋友"
            data-testid="contacts-plus"
            onClick={() => navigate("/friend-new")}
          >
            <Icon name="plus" size={24} />
          </button>
        }
      >
        <div className="search-box" role="search">
          <Icon name="search" size={18} />
          <input
            className="search-box__input"
            type="text"
            placeholder="搜索名字、备注或标签"
            aria-label="搜索朋友"
            data-testid="contacts-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </PageHeader>
      <div
        className="page-scroll contacts-scroll"
        ref={scrollRef}
        data-testid="scroll-contacts"
        data-scroll-key="contacts"
      >
        {/* 操作区（02 P02-B）：新建 / 导入角色卡 / 添加示例 */}
        <div className="contacts-actions" data-testid="contacts-actions">
          <button type="button" className="contacts-action" onClick={() => navigate("/friend-new")}>
            <Icon name="user" size={20} />
            新建朋友
          </button>
          <button type="button" className="contacts-action" onClick={() => navigate("/friend-new")}>
            <Icon name="file" size={20} />
            导入角色卡
          </button>
          <button
            type="button"
            className="contacts-action"
            data-testid="contacts-add-example"
            onClick={() => {
              // 示例朋友由后端首次启动预置（可删、不复活）；此处引导去编辑示例。
              const example = friends.find((f) => f.name.includes("示例"));
              if (example) navigate(`/friend-edit/${example.id}`);
              else navigate("/friend-new");
            }}
          >
            <Icon name="sparkles" size={20} />
            添加示例
          </button>
        </div>

        {friends.length === 0 ? (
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
              onClick={() => navigate("/friend-new")}
              data-testid="contacts-empty-import"
            >
              导入角色卡
            </button>
          </div>
        ) : (
          <>
            {groups.map(([group, list]) => (
            <section key={group} className="contact-group" data-testid={`contact-group-${group}`}>
              <button
                type="button"
                className="contact-group__title"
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
                {collapsed.has(group) ? "▸" : "▾"} {group}
              </button>
              {collapsed.has(group)
                ? null
                : list.map((f) => {
                const resting = isResting(f.id, { wakeStart: f.wakeStart, wakeEnd: f.wakeEnd });
                return (
                  <div key={f.id}>
                    <div
                      ref={(el) => {
                        if (el) anchors.current.set(indexLetterOf(displayName(f)), el);
                      }}
                    />
                    <div
                      className="friend-row"
                      role="button"
                      tabIndex={0}
                      data-testid={`contacts-friend-${f.id}`}
                      onClick={() => {
                        if (Date.now() < suppressClickUntil.current) return;
                        navigate(`/friend/${f.id}`);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") navigate(`/friend/${f.id}`);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        suppressClickUntil.current = Date.now() + 700;
                        setActionFor(f);
                      }}
                    >
                      {/* 状态只用绿/灰点（定版）：关作息恒绿；无可见状态文字 */}
                      <span
                        className={`status-dot ${resting ? "" : "status-dot--ok"}`}
                        data-testid={`contacts-status-${f.id}`}
                        role="img"
                        aria-label={resting ? "休息中" : "在线"}
                      />
                      <Avatar src={f.avatar} name={displayName(f)} />
                      <span className="friend-row__text">
                        <span className="friend-row__name">{displayName(f)}</span>
                        {f.modelBound ? null : <span className="friend-row__meta">未绑模型</span>}
                        {f.signature ? (
                          <span className="friend-row__signature" data-testid={`contacts-sign-${f.id}`}>
                            {f.signature}
                          </span>
                        ) : null}
                      </span>
                      {/* UI 重做轮 M6U-B：长按菜单的点按替代入口（触控 ≥44dp） */}
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="朋友操作"
                        data-testid={`contacts-more-${f.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          suppressClickUntil.current = Date.now() + 700;
                          setActionFor(f);
                        }}
                      >
                        <Icon name="more-horizontal" size={18} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
          </>
        )}
        {friends.length > 0 ? (
          <p className="contacts-count" data-testid="contacts-count">
            共 {friends.length} 位朋友
          </p>
        ) : null}
      </div>

      {/* 字母索引条（02 P02-C） */}
      {friends.length > 0 ? (
        <div className="alpha-index" data-testid="contacts-alpha-index">
          {letters.map((l) => (
            <button type="button" key={l} className="alpha-index__item" onClick={() => jumpTo(l)}>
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
                className="primary-button"
                data-testid="contacts-action-message"
                onClick={() => {
                  navigate(`/chat/${actionFor.id}`);
                  setActionFor(null);
                }}
              >
                发消息
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="contacts-action-pin"
                onClick={() => {
                  // 置顶作用于会话列表（P01），这里直接置顶后提示
                  const f = actionFor;
                  setActionFor(null);
                  void socialApi.conversationSetFlags(f.id, true, null);
                }}
              >
                置顶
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
                编辑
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
                移动分组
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
                查看详情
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
                删除
              </button>
              <button type="button" className="ghost-button" onClick={() => setActionFor(null)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} testId="contacts-delete-dialog" closeOnMask={false} title={<>删除朋友「{displayName(confirmDelete)}」？</>}>
            <p className="form-error">
              他的人设、记忆与全部聊天记录都会删除，不可恢复。这与「删除会话」不同：删会话只清聊天记录。
            </p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={deleting}
                data-testid="contacts-delete-confirm"
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await api.friendDelete(confirmDelete.id);
                    setConfirmDelete(null);
                    await reload();
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                确认删除
              </button>
            </div>
        </Sheet>
      ) : null}
      {moveFor ? (
        <Sheet onClose={() => setMoveFor(null)} testId="contacts-move-group-sheet" title={<>移动「{displayName(moveFor)}」到分组</>}>
            <div className="group-chip-row">
              {groups.map(([g]) => (
                <button
                  key={g}
                  type="button"
                  className={`friend-chip ${moveGroup === g ? "friend-chip--active" : ""}`}
                  data-testid={`contacts-move-chip-${g}`}
                  onClick={() => setMoveGroup(g)}
                >
                  {g}
                </button>
              ))}
              <button
                type="button"
                className={`friend-chip ${moveGroup === "" ? "friend-chip--active" : ""}`}
                data-testid="contacts-move-chip-default"
                onClick={() => setMoveGroup("")}
              >
                我的朋友
              </button>
            </div>
            <input
              className="text-input"
              placeholder="或输入新分组名"
              aria-label="新分组名"
              data-testid="contacts-move-input"
              value={moveGroup}
              onChange={(e) => setMoveGroup(e.target.value)}
            />
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setMoveFor(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="contacts-move-confirm"
                onClick={async () => {
                  const f = moveFor;
                  await api.friendSetGroup(f.id, moveGroup.trim() || null);
                  setMoveFor(null);
                  void reload();
                }}
              >
                移动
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

function MomentsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "moments";
  const [moments, setMoments] = useState<Awaited<ReturnType<typeof socialApi.momentList>>>([]);
  const [loaded, setLoaded] = useState(false);
  const [menuFor, setMenuFor] = useState<Awaited<ReturnType<typeof socialApi.momentList>>[number] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Awaited<ReturnType<typeof socialApi.momentList>>[number] | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // H2A：封面 + 我的头像名字顶部
  const [me, setMe] = useState<MeProfile | null>(null);
  // 动态作者显示名：MomentRow 只有 authorName（网名），按 authorFriendId 映射备注
  const [authorMap, setAuthorMap] = useState<Map<string, FriendListItem>>(new Map());

  const reload = () =>
    socialApi
      .momentList(null, 50)
      .then((rows) => {
        setMoments(rows);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));

  useEffect(() => {
    if (active) {
      void reload();
      void socialApi.meProfileGet().then(setMe).catch(() => undefined);
      void api.friendList().then((list) => setAuthorMap(new Map(list.map((f) => [f.id, f])))).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  return (
    <>
      <PageHeader
        title="动态"
        testId="header-moments"
        right={
          <button
            type="button"
            className="icon-button"
            aria-label="发布动态"
            data-testid="moments-publish"
            onClick={() => navigate("/moment-publish")}
          >
            <Icon name="edit" size={22} />
          </button>
        }
      >
        {/* H2A：封面 + 我的头像名字 */}
        <div className="moments-cover" data-testid="moments-cover">
          <div
            className="moments-cover__bg"
            aria-hidden="true"
            style={me?.avatar ? { backgroundImage: `url(${me.avatar})` } : undefined}
          />
          <div className="moments-cover__who">
            <Avatar src={me?.avatar ?? null} name={me?.name ?? "我"} size={52} />
            <span className="moments-cover__name">{me?.name ?? "我"}</span>
          </div>
        </div>
      </PageHeader>
      <div className="page-scroll" data-testid="scroll-moments" data-scroll-key="moments">
        {loaded && moments.length === 0 ? (
          <div className="state-card" data-testid="moments-empty">
            <Icon name="image" size={30} />
            <p>还没有动态</p>
            <p className="state-card__hint">记录一段日常，或替朋友发条动态</p>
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
            {moments.map((m) => (
              <article
                key={m.id}
                className="moment-card"
                data-testid={`moment-${m.id}`}
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/moment/${m.id}`)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    navigate(`/moment/${m.id}`);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenuFor(m);
                }}
              >
                <div className="moment-card__head">
                  <Avatar src={m.authorAvatar} name={m.authorFriendId ? displayName(authorMap.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName} size={38} />
                  <div className="moment-card__who">
                    <span className="moment-card__name">{m.authorFriendId ? displayName(authorMap.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName}</span>
                    <span className="moment-card__time">{fmtWhen(m.createdAt)}</span>
                  </div>
                  {/* UI 重做轮 M6U-B：长按菜单的点按替代入口（触控 ≥44dp，键盘可达） */}
                  <button
                    type="button"
                    className="icon-button moment-card__more"
                    aria-label="动态操作"
                    data-testid={`moment-more-${m.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuFor(m);
                    }}
                  >
                    <Icon name="more-horizontal" size={18} />
                  </button>
                </div>
                {m.content ? <p className="moment-card__text">{m.content}</p> : null}
                {(m.thumbs.length ? m.thumbs : m.images).length > 0 ? (
                  // 审计⑪：列表用缩略图渲染（thumbs），不全量读回大图
                  <div className={`moment-grid moment-grid--${Math.min((m.thumbs.length ? m.thumbs : m.images).length, 9)}`}>
                    {(m.thumbs.length ? m.thumbs : m.images).slice(0, 9).map((img, i) => (
                      <img
                        key={i}
                        src={img}
                        alt=""
                        className="moment-grid__img"
                        onError={(e) => {
                          // UI 重做轮 M6U-B：图片 onError 兜底——加载失败隐藏，不显破图
                          (e.currentTarget as HTMLImageElement).style.display = "none";
                        }}
                      />
                    ))}
                  </div>
                ) : null}
                {m.location ? (
                  <p className="moment-card__location">
                    <Icon name="map-pin" size={13} /> {m.location}
                  </p>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </div>
      {menuFor ? (
        <Sheet onClose={() => setMenuFor(null)} testId="moment-menu" title={<>动态操作</>}>
            <div className="leave-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="moment-menu-copy"
                onClick={() => {
                  void navigator.clipboard?.writeText(menuFor.content).catch(() => undefined);
                  setToast("已复制文字");
                  setMenuFor(null);
                }}
              >
                复制文字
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
                删除
              </button>
              <button type="button" className="ghost-button" onClick={() => setMenuFor(null)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} closeOnMask={false} title={<>删除这条动态？</>}>
            <p className="form-error">删除后不可恢复。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="moment-delete-confirm"
                onClick={() => {
                  const target = confirmDelete;
                  setConfirmDelete(null);
                  void socialApi.momentDelete(target.id).then(reload);
                }}
              >
                确认删除
              </button>
            </div>
        </Sheet>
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

const ME_ENTRIES: ReadonlyArray<{
  path: string;
  pageId: string;
  title: string;
  icon: "palette" | "puzzle" | "server" | "database" | "settings" | "info" | "image" | "user";
  /** 里程碑标注：未实现的占位页标注所属里程碑（M3 审计⑫）；本轮实现的不标注 */
  badge?: string;
}> = [
  { path: "/appearance", pageId: "P10", title: "主题外观", icon: "palette" },
  { path: "/plugins", pageId: "P11", title: "插件中心", icon: "puzzle" },
  { path: "/model-service", pageId: "P12", title: "模型服务", icon: "server" },
  { path: "/backup", pageId: "P13", title: "数据备份", icon: "database", badge: "" },
  { path: "/settings", pageId: "P14", title: "设置", icon: "settings" },
  { path: "/tokenspec", pageId: "P16", title: "设计规格", icon: "palette" },
  { path: "/about", pageId: "P15", title: "关于", icon: "info" },
];

function MeTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "me";
  const [profile, setProfile] = useState<MeProfile | null>(null);
  const [stats, setStats] = useState<GlobalStats | null>(null);

  useEffect(() => {
    if (!active) return;
    void socialApi.meProfileGet().then((p) => setProfile(p ?? { name: "我", avatar: null, signature: "" }));
    void socialApi.globalStats().then(setStats).catch(() => undefined);
  }, [active]);

  return (
    <>
      <PageHeader title="我的" testId="header-me" />
      <div className="page-scroll" data-testid="scroll-me" data-scroll-key="me">
        <div className="profile-card" data-testid="me-profile">
          <Avatar src={profile?.avatar} name={profile?.name || "我"} size={56} />
          <div className="profile-card__text">
            <p className="profile-card__name">{profile?.name || "我"}</p>
            <p className="profile-card__sub">{profile?.signature || "这个人很酷，什么都没写"}</p>
          </div>
          <button
            type="button"
            className="ghost-button"
            data-testid="me-edit-entry"
            onClick={() => navigate("/me-edit")}
          >
            编辑资料
          </button>
        </div>

        <section className="stats-section" data-testid="me-stats">
          <h3 className="section-title">数据概览</h3>
          <div className="stats-row">
            <div className="stats-cell">
              <span className="stats-cell__num">{stats?.friendCount ?? 0}</span>
              <span className="stats-cell__label">朋友</span>
            </div>
            <div className="stats-cell">
              <span className="stats-cell__num">{stats?.messageCount ?? 0}</span>
              <span className="stats-cell__label">消息</span>
            </div>
            <div className="stats-cell">
              <span className="stats-cell__num">{stats?.totalTokens ?? 0}</span>
              <span className="stats-cell__label">累计 Token</span>
            </div>
          </div>
        </section>

        <section className="token-card" data-testid="me-token-card">
          <h3 className="section-title">本月 Token 总览</h3>
          {stats ? (
            <>
              <div className="token-card__row">
                <span>输入 {stats.monthInputTokens}</span>
                <span>输出 {stats.monthOutputTokens}</span>
                <span>合计 {stats.monthTotalTokens}</span>
              </div>
              <p className="token-card__hint">
                本月 {stats.monthTurns} 次回复
                {stats.unreturnedUsageTurns > 0
                  ? ` · ${stats.unreturnedUsageTurns} 次回复的服务商未返回用量`
                  : ""}
                （真实用量统计，不含估算）
              </p>
            </>
          ) : (
            <p className="token-card__hint">统计中…</p>
          )}
        </section>

        {/* J2B：我的动态只有入口行，无缩略图（M3 审计⑫） */}
        <button
          type="button"
          className="provider-row"
          data-testid="me-moments-entry"
          onClick={() => navigate("/moment-list/me")}
        >
          <Icon name="image" size={20} />
          <span className="provider-row__text">
            <span className="provider-row__name">我的动态</span>
            <span className="provider-row__meta">看我发布的全部动态</span>
          </span>
          <Icon name="chevron-right" size={18} className="entry-row__chevron" />
        </button>

        <div className="entry-grid" data-testid="me-entry-grid" data-plugin-slot="me-entry-grid">
          {ME_ENTRIES.map((e) => (
            <button
              type="button"
              key={e.path}
              className="entry-grid__item"
              onClick={() => navigate(e.path)}
              data-testid={`entry-${e.pageId.toLowerCase()}`}
            >
              <Icon name={e.icon} size={22} />
              <span>{e.title}</span>
              {e.badge ? <em className="entry-grid__badge">{e.badge}</em> : null}
            </button>
          ))}
        </div>

        {/* 插件宿主：我的页入口槽（仅启用插件时呈现，见 PluginSlot） */}
        <PluginSlot id="mine.entries" />

        <p className="version-line" data-testid="version-line">
          絮语 Xuyu 安卓移动端 · 版本 {__APP_VERSION__}
        </p>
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
