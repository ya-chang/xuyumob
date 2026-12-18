import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { EntryRow, PageHeader, PlaceholderRows } from "../components/ShellParts";
import { api, type FriendListItem } from "../lib/api";
import { navigate, useNav, type TabKey } from "../lib/router";

function MessagesTab() {
  return (
    <>
      <PageHeader
        title="消息"
        testId="header-messages"
        right={
          <button
            type="button"
            className="icon-button"
            aria-label="新建（占位）"
            data-testid="messages-plus"
            onClick={() => navigate("/friend-new")}
          >
            <Icon name="plus" size={24} />
          </button>
        }
      >
        <div className="search-placeholder" role="search">
          <Icon name="search" size={18} />
          <input
            className="search-placeholder__input"
            type="text"
            placeholder="搜索朋友或聊天记录（占位）"
            aria-label="搜索占位输入框"
            data-testid="messages-search-input"
          />
        </div>
      </PageHeader>
      <div className="page-scroll" data-testid="scroll-messages" data-scroll-key="messages">
        <p className="placeholder-note">M0 地基 · 消息页占位（P01），业务内容在 M1 起实现。</p>
        <EntryRow
          icon={<Icon name="message-circle" size={20} />}
          title="聊天（占位入口）"
          subtitle="通往二级页 P05，验证压栈与返回"
          badge="P05"
          onClick={() => navigate("/chat")}
          testId="entry-chat"
        />
        <label className="keyboard-probe">
          <span className="keyboard-probe__label">键盘验证占位输入框</span>
          <input
            className="text-input"
            type="text"
            placeholder="点我弹起键盘：底栏应隐藏且不上浮"
            aria-label="键盘验证占位输入框"
            data-testid="keyboard-probe-input"
          />
        </label>
        <PlaceholderRows count={24} prefix="messages" />
      </div>
    </>
  );
}

/** 当前是否清醒（作息时段驱动，非在线状态；支持跨夜时段）。 */
function isAwake(f: FriendListItem, now: Date): boolean {
  const cur = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = f.wakeStart.split(":").map(Number);
  const [eh, em] = f.wakeEnd.split(":").map(Number);
  const start = (sh || 0) * 60 + (sm || 0);
  const end = (eh || 0) * 60 + (em || 0);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 通讯录最小组（M1：头像/名字/作息状态点，点进聊天，长按进编辑/删除）。完整 P02 是 M2。 */
function ContactsTab() {
  const { route } = useNav();
  const active = route.kind === "tab" && route.tab === "contacts";
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [actionFor, setActionFor] = useState<FriendListItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<FriendListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const pressTimer = useState<{ id: ReturnType<typeof setTimeout> | null }>(() => ({ id: null }))[0];

  const reload = async () => {
    setState("loading");
    try {
      setFriends(await api.friendList());
      setState("ready");
    } catch {
      setState("error");
    }
  };

  useEffect(() => {
    if (active) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const startPress = (f: FriendListItem) => {
    pressTimer.id = setTimeout(() => setActionFor(f), 500);
  };
  const endPress = () => {
    if (pressTimer.id) clearTimeout(pressTimer.id);
    pressTimer.id = null;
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
      <div className="page-scroll" data-testid="scroll-contacts" data-scroll-key="contacts">
        {state === "loading" ? (
          <div className="skeleton-list" data-testid="contacts-loading">
            {[0, 1, 2].map((i) => (
              <div className="skeleton-row" key={i} />
            ))}
          </div>
        ) : null}
        {state === "error" ? (
          <div className="state-card" data-testid="contacts-error">
            <p>加载失败，请重试</p>
            <button type="button" className="ghost-button" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : null}
        {state === "ready" && friends.length === 0 ? (
          <div className="state-card" data-testid="contacts-empty">
            <Icon name="users" size={28} />
            <p>还没有朋友</p>
            <p className="state-card__hint">新建或导入一位朋友，开始聊天</p>
            <button type="button" className="primary-button" onClick={() => navigate("/friend-new")} data-testid="contacts-empty-add">
              新建朋友
            </button>
          </div>
        ) : null}
        {state === "ready" && friends.length > 0 ? (
          <div className="friend-list" data-testid="contacts-list">
            {friends.map((f) => {
              const awake = isAwake(f, new Date());
              return (
                <div
                  key={f.id}
                  className="friend-row"
                  role="button"
                  tabIndex={0}
                  onClick={() => navigate(`/chat/${f.id}`)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") navigate(`/chat/${f.id}`);
                  }}
                  onPointerDown={() => startPress(f)}
                  onPointerUp={endPress}
                  onPointerLeave={endPress}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setActionFor(f);
                  }}
                  data-testid={`contacts-friend-${f.id}`}
                >
                  <span className={`status-dot ${awake ? "status-dot--ok" : ""}`} data-testid={`contacts-status-${f.id}`} />
                  {f.avatar ? (
                    <img src={f.avatar} alt="" className="friend-row__avatar" />
                  ) : (
                    <span className="friend-row__avatar friend-row__avatar--placeholder" aria-hidden="true">
                      <Icon name="user" size={20} />
                    </span>
                  )}
                  <span className="provider-row__text">
                    <span className="provider-row__name">{f.name}</span>
                    <span className="provider-row__meta">
                      {awake ? "清醒" : "休息"}
                      {f.modelBound ? "" : " · 未绑模型"}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="更多操作"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActionFor(f);
                    }}
                    data-testid={`contacts-more-${f.id}`}
                  >
                    <Icon name="more-horizontal" size={20} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {actionFor ? (
        <div className="sheet-mask" data-testid="contacts-action-sheet">
          <div className="sheet">
            <h2 className="sheet__title">{actionFor.name}</h2>
            <div className="leave-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  navigate(`/friend-edit/${actionFor.id}`);
                  setActionFor(null);
                }}
                data-testid="contacts-action-edit"
              >
                编辑人设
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
                onClick={() => {
                  setConfirmDelete(actionFor);
                  setActionFor(null);
                }}
                data-testid="contacts-action-delete"
              >
                删除朋友
              </button>
              <button type="button" className="ghost-button" onClick={() => setActionFor(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="sheet-mask" data-testid="contacts-delete-dialog">
          <div className="sheet">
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
                data-testid="contacts-delete-confirm"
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

function MomentsTab() {
  return (
    <>
      <PageHeader title="动态" testId="header-moments" />
      <div className="page-scroll" data-testid="scroll-moments" data-scroll-key="moments">
        <p className="placeholder-note">M0 地基 · 动态页占位（P03），业务内容在 M2 起实现。</p>
        <EntryRow
          icon={<Icon name="image" size={20} />}
          title="动态详情 / 发布（占位入口）"
          badge="P09"
          onClick={() => navigate("/moment")}
          testId="entry-moment"
        />
        <PlaceholderRows count={24} prefix="moments" />
      </div>
    </>
  );
}

const ME_ENTRIES: ReadonlyArray<{
  path: string;
  pageId: string;
  title: string;
  subtitle: string;
  icon: "palette" | "puzzle" | "server" | "database" | "settings" | "info";
}> = [
  { path: "/appearance", pageId: "P10", title: "主题外观", subtitle: "原版主题 · 设计变量", icon: "palette" },
  { path: "/plugins", pageId: "P11", title: "插件中心", subtitle: "主题 / 提示词 / 表情包", icon: "puzzle" },
  { path: "/model-service", pageId: "P12", title: "模型服务", subtitle: "服务商与 Token 预算", icon: "server" },
  { path: "/backup", pageId: "P13", title: "数据备份", subtitle: "本地导出与恢复", icon: "database" },
  { path: "/settings", pageId: "P14", title: "设置", subtitle: "聊天 · 通知 · 隐私", icon: "settings" },
  { path: "/about", pageId: "P15", title: "关于", subtitle: "版本与检查更新", icon: "info" },
];

function MeTab() {
  return (
    <>
      <PageHeader title="我的" testId="header-me" />
      <div className="page-scroll" data-testid="scroll-me" data-scroll-key="me">
        <div className="profile-placeholder">
          <span className="profile-placeholder__avatar" aria-hidden="true">
            <Icon name="user" size={26} />
          </span>
          <span className="profile-placeholder__text">
            <span className="profile-placeholder__name">我的（占位）</span>
            <span className="profile-placeholder__sub">M0 地基 · 骨架页</span>
          </span>
        </div>
        <p className="placeholder-note">M0 地基 · 我的页占位（P04）。以下入口只验证二级页路由与返回。</p>
        <div className="entry-list">
          {ME_ENTRIES.map((e) => (
            <EntryRow
              key={e.path}
              icon={<Icon name={e.icon} size={20} />}
              title={e.title}
              subtitle={e.subtitle}
              badge={e.pageId}
              onClick={() => navigate(e.path)}
              testId={`entry-${e.pageId.toLowerCase()}`}
            />
          ))}
        </div>
        <p className="version-line" data-testid="version-line">
          絮语 Xuyu 安卓移动端 · 版本 {__APP_VERSION__} · M0 地基
        </p>
        <PlaceholderRows count={12} prefix="me" />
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