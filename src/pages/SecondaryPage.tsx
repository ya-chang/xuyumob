import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { goBack, type Route } from "../lib/router";
import { ChatPage } from "./ChatPage";
import { FriendDetailPage } from "./FriendDetailPage";
import { FriendEditPage } from "./FriendEditPage";
import { NewFriendPage } from "./NewFriendPage";
import { ProviderPage } from "./ProviderPage";

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

const PLACEHOLDER_DESC: Record<string, string> = {
  P05: "聊天页占位：流式对话、记忆与 Token 显示在 M1 实现。",
  P06: "朋友详情页占位：人设与关系数据在 M1/M2 实现。",
  P07: "朋友编辑页占位：人设编辑与未保存守卫在 M1 实现。",
  P08: "新建朋友页占位：模板 / 空白 / 导入角色卡在 M1 实现。",
  P09: "动态详情 / 发布页占位：动态图片管线在 M2 实现。",
  P10: "主题外观页占位：设计变量已就绪，外观调节在 M3 实现。",
  P11: "插件中心占位：主题 / 提示词 / 表情包在 M3 实现。",
  P12: "模型服务页占位：服务商、Keystore 与预算设置在 M1 实现。",
  P13: "数据备份页占位：导出、恢复与快照回滚在 M4 实现。",
  P14: "设置页占位：全局开关与通知在 M3 实现。",
  P15: "关于页占位：版本信息与手动检查更新在 M3/M4 实现。",
};

interface SecondaryPageProps {
  route: SecondaryRoute;
}

/** 二级页：M1 起按 pageId 分发真实页面，其余保持占位；返回走统一 History 栈。 */
export function SecondaryPage({ route }: SecondaryPageProps) {
  const isChat = route.path === "/chat";
  if (route.pageId === "P05") {
    return <ChatPage parentTab={route.parentTab} friendId={route.params.friendId ?? ""} />;
  }
  if (route.pageId === "P12") {
    return <ProviderPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P08") {
    return <NewFriendPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P07") {
    return <FriendEditPage parentTab={route.parentTab} friendId={route.params.id ?? "new"} />;
  }
  if (route.pageId === "P06") {
    return <FriendDetailPage parentTab={route.parentTab} friendId={route.params.id ?? ""} />;
  }
  return (
    <section
      className="secondary-page"
      data-testid={`secondary-${route.pageId}`}
      data-page-id={route.pageId}
      aria-label={route.title}
    >
      <PageHeader
        title={route.title}
        onBack={() => goBack(route.parentTab)}
        testId={`secondary-header-${route.pageId}`}
        right={
          <button type="button" className="icon-button" aria-label="更多（占位）" data-testid="secondary-more">
            <Icon name="more-horizontal" size={22} />
          </button>
        }
      />
      <div className="page-scroll" data-testid={`secondary-scroll-${route.pageId}`}>
        <div className="placeholder-card">
          <span className="page-id-badge page-id-badge--lg">{route.pageId}</span>
          <h2 className="placeholder-card__title">{route.title}（占位）</h2>
          <p className="placeholder-card__desc">{PLACEHOLDER_DESC[route.pageId]}</p>
          <p className="placeholder-card__hint">M0 地基不实现任何后续里程碑业务功能。</p>
        </div>
        <button
          type="button"
          className="ghost-button"
          onClick={() => goBack(route.parentTab)}
          data-testid="secondary-back-inline"
        >
          <Icon name="arrow-left" size={18} />
          <span>返回上一级</span>
        </button>
      </div>
      {isChat ? (
        <div className="composer-placeholder" data-testid="chat-composer">
          <button type="button" className="icon-button" aria-label="表情（占位）">
            <Icon name="smile" size={22} />
          </button>
          <input
            className="composer-placeholder__input"
            type="text"
            placeholder="聊天输入框（占位，验证键盘）"
            aria-label="聊天输入框占位"
            data-testid="chat-placeholder-input"
          />
          <button type="button" className="icon-button" aria-label="发送（占位）">
            <Icon name="send" size={20} />
          </button>
        </div>
      ) : null}
    </section>
  );
}