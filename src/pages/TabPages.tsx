import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { EntryRow, PageHeader, PlaceholderRows } from "../components/ShellParts";
import { navigate, type TabKey } from "../lib/router";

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

function ContactsTab() {
  return (
    <>
      <PageHeader title="通讯录" testId="header-contacts" />
      <div className="page-scroll" data-testid="scroll-contacts" data-scroll-key="contacts">
        <p className="placeholder-note">M0 地基 · 通讯录页占位（P02），业务内容在 M2 起实现。</p>
        <EntryRow
          icon={<Icon name="user" size={20} />}
          title="朋友详情（占位入口）"
          badge="P06"
          onClick={() => navigate("/friend")}
          testId="entry-friend"
        />
        <EntryRow
          icon={<Icon name="palette" size={20} />}
          title="编辑朋友（占位入口）"
          badge="P07"
          onClick={() => navigate("/friend-edit")}
          testId="entry-friend-edit"
        />
        <EntryRow
          icon={<Icon name="plus" size={20} />}
          title="新建朋友（占位入口）"
          badge="P08"
          onClick={() => navigate("/friend-new")}
          testId="entry-friend-new"
        />
        <PlaceholderRows count={24} prefix="contacts" />
      </div>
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