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
import { isAwake } from "../lib/presence";
import "../styles/social.css";

// ---------------------------------------------------------------------------
// 共用小组件
// ---------------------------------------------------------------------------

export function Avatar({ src, name, size = 44 }: { src?: string | null; name: string; size?: number }) {
  if (src) {
    return <img src={src} alt="" className="avatar" style={{ width: size, height: size }} />;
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

// ---------------------------------------------------------------------------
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
        </div>
      );
    }
    if (emptyState === "no-chats") {
      return (
        <div className="state-card" data-testid="messages-empty-nochat">
          <div className="state-illustration" aria-hidden="true">
            <Icon name="users" size={34} />
          </div>
          <p className="state-card__title">还没有聊天</p>
          <p className="state-card__hint">选一位朋友，开始第一段对话</p>
          <div className="friend-chip-row">
            {friends.slice(0, 6).map((f) => (
              <button
                type="button"
                className="friend-chip"
                key={f.id}
                onClick={() => navigate(`/chat/${f.id}`)}
                data-testid={`messages-empty-friend-${f.id}`}
              >
                <Avatar src={f.avatar} name={f.name} size={48} />
                <span className="friend-chip__name">{f.name}</span>
              </button>
            ))}
          </div>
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
                          <Avatar src={h.avatar} name={h.friendName} size={36} />
                          <span className="search-hit__name">{h.friendName}</span>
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
                              if (fid) navigate(`/chat/${fid}`);
                            });
                          }}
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
            {loaded && conversations.length === 0 ? renderEmpty() : null}
            {conversations.length > 0 ? (
              <div className="conversation-list" data-testid="conversation-list">
                {conversations.map((c) => {
                  const awake = isAwake({ wakeStart: c.wakeStart, wakeEnd: c.wakeEnd });
                  return (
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
                        <Avatar src={c.avatar} name={c.name} />
                        <span
                          className={`status-dot ${awake ? "status-dot--ok" : ""}`}
                          data-testid={`conv-status-${c.friendId}`}
                        />
                      </span>
                      <span className="conversation-row__text">
                        <span className="conversation-row__top">
                          <span className="conversation-row__name">
                            {c.pinned ? <Icon name="pin" size={12} /> : null}
                            {c.remark || c.name}
                          </span>
                          <span className="conversation-row__time">{fmtWhen(c.lastMessageAt)}</span>
                        </span>
                        <span className="conversation-row__bottom">
                          <span className="conversation-row__preview">
                            {c.draft ? <em className="draft-flag">[草稿]</em> : null}
                            {c.draft || c.lastPreview || (c.lastStatus === "failed" ? "[失败]" : "打个招呼吧")}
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
                  );
                })}
              </div>
            ) : null}
          </>
        )}
      </div>

      {plusOpen ? (
        <div className="sheet-mask" data-testid="messages-plus-sheet" onClick={() => setPlusOpen(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">新建</h2>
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
                  navigate("/friend-new");
                }}
              >
                导入角色卡
              </button>
              <button type="button" className="ghost-button" onClick={() => setPlusOpen(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {actionFor ? (
        <div className="sheet-mask" data-testid="conversation-action-sheet" onClick={() => setActionFor(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">{actionFor.name}</h2>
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
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="sheet-mask" data-testid="conversation-delete-dialog" onClick={() => setConfirmDelete(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">删除与「{confirmDelete.name}」的会话？</h2>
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
                  void socialApi.conversationClear(c.friendId).then(reload);
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// P02 通讯录页
// ---------------------------------------------------------------------------

function indexLetterOf(name: string): string {
  const first = name.trim().slice(0, 1).toUpperCase();
  return /^[A-Z]$/.test(first) ? first : "#";
}

function ContactsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "contacts";
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [actionFor, setActionFor] = useState<FriendListItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<FriendListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 审计⑪：长按弹菜单后抑制随之而来的 click，避免误导航。
  const suppressClickUntil = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchors = useRef<Map<string, HTMLDivElement>>(new Map());

  const reload = () => api.friendList().then(setFriends).catch(() => undefined);

  useEffect(() => {
    if (active) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // 分组：自定义分组（groupName），示例组固定在末尾（02 D7A）。
  const groups = useMemo(() => {
    const map = new Map<string, FriendListItem[]>();
    for (const f of friends) {
      const g = f.groupName?.trim() || "我的朋友";
      const list = map.get(g) ?? [];
      list.push(f);
      map.set(g, list);
    }
    const entries = [...map.entries()].map(([g, list]) => {
      list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      return [g, list] as const;
    });
    entries.sort((a, b) => {
      const aSample = a[0] === "示例" ? 1 : 0;
      const bSample = b[0] === "示例" ? 1 : 0;
      return aSample - bSample;
    });
    return entries;
  }, [friends]);

  const letters = useMemo(() => {
    const set = new Set<string>();
    for (const f of friends) set.add(indexLetterOf(f.name));
    return ["↑", ...[...set].sort(), "#"].filter((v, i, arr) => arr.indexOf(v) === i);
  }, [friends]);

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
      />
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
          </div>
        ) : (
          groups.map(([group, list]) => (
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
                const awake = isAwake({ wakeStart: f.wakeStart, wakeEnd: f.wakeEnd });
                return (
                  <div key={f.id}>
                    <div
                      ref={(el) => {
                        if (el) anchors.current.set(indexLetterOf(f.name), el);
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
                      <span
                        className={`status-dot ${awake ? "status-dot--ok" : ""}`}
                        data-testid={`contacts-status-${f.id}`}
                      />
                      <Avatar src={f.avatar} name={f.name} />
                      <span className="friend-row__text">
                        <span className="friend-row__name">{f.name}</span>
                        <span className="friend-row__meta">
                          {awake ? "清醒" : "休息"}
                          {f.modelBound ? "" : " · 未绑模型"}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="更多操作"
                        data-testid={`contacts-more-${f.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionFor(f);
                        }}
                      >
                        <Icon name="more-horizontal" size={20} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          ))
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
        <div className="sheet-mask" data-testid="contacts-action-sheet" onClick={() => setActionFor(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">{actionFor.name}</h2>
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
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="sheet-mask" data-testid="contacts-delete-dialog" onClick={() => setConfirmDelete(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">删除朋友「{confirmDelete.name}」？</h2>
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
          </div>
        </div>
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

  const reload = () =>
    socialApi
      .momentList(null, 50)
      .then((rows) => {
        setMoments(rows);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));

  useEffect(() => {
    if (active) void reload();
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
      />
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
                onClick={() => navigate(`/moment/${m.id}`)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenuFor(m);
                }}
              >
                <div className="moment-card__head">
                  <Avatar src={m.authorAvatar} name={m.authorName} size={38} />
                  <div className="moment-card__who">
                    <span className="moment-card__name">{m.authorName}</span>
                    <span className="moment-card__time">{fmtWhen(m.createdAt)}</span>
                  </div>
                </div>
                {m.content ? <p className="moment-card__text">{m.content}</p> : null}
                {m.images.length > 0 ? (
                  <div className={`moment-grid moment-grid--${Math.min(m.images.length, 9)}`}>
                    {m.images.slice(0, 9).map((img, i) => (
                      <img key={i} src={img} alt="" className="moment-grid__img" />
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
        <div className="sheet-mask" data-testid="moment-menu" onClick={() => setMenuFor(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">动态操作</h2>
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
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="sheet-mask" onClick={() => setConfirmDelete(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">删除这条动态？</h2>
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
          </div>
        </div>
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
}> = [
  { path: "/appearance", pageId: "P10", title: "主题外观", icon: "palette" },
  { path: "/plugins", pageId: "P11", title: "插件中心", icon: "puzzle" },
  { path: "/model-service", pageId: "P12", title: "模型服务", icon: "server" },
  { path: "/backup", pageId: "P13", title: "数据备份", icon: "database" },
  { path: "/settings", pageId: "P14", title: "设置", icon: "settings" },
  { path: "/about", pageId: "P15", title: "关于", icon: "info" },
  { path: "/moment-list/me", pageId: "P03M", title: "我的动态", icon: "image" },
  { path: "/me-edit", pageId: "P04E", title: "编辑资料", icon: "user" },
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

        <div className="entry-grid" data-testid="me-entry-grid">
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
            </button>
          ))}
        </div>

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
