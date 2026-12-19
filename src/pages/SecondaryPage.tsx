import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { goBack, type Route } from "../lib/router";
import { ChatPage } from "./ChatPage";
import { FriendDetailPage } from "./FriendDetailPage";
import { FriendEditPage } from "./FriendEditPage";
import { MeEditPage } from "./MeEditPage";
import { MomentDetailPage, MomentListPage, MomentPublishPage } from "./MomentPages";
import { NewFriendPage } from "./NewFriendPage";
import { ProviderPage } from "./ProviderPage";

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

const PLACEHOLDER_DESC: Record<string, string> = {
  P10: "主题外观：设计变量与主题基调已就绪，外观调节目标 M3。",
  P11: "插件中心：主题 / 提示词 / 表情包目标 M3。",
  P13: "数据备份：导出、恢复与快照回滚目标 M4。",
  P14: "设置：全局开关与通知目标 M3。",
  P15: "关于：版本信息与手动检查更新目标 M3/M4。",
};

interface SecondaryPageProps {
  route: SecondaryRoute;
}

/** 二级页统一分发（M2 起社交壳页面全部接入，剩余占位仅 P10/P11/P13/P14/P15）。 */
export function SecondaryPage({ route }: SecondaryPageProps) {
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
  if (route.pageId === "P04E") {
    return <MeEditPage />;
  }
  if (route.pageId === "P09P") {
    return <MomentPublishPage />;
  }
  if (route.pageId === "P09D") {
    return <MomentDetailPage parentTab={route.parentTab} momentId={route.params.id ?? ""} />;
  }
  if (route.pageId === "P03L") {
    return <MomentListPage parentTab={route.parentTab} author={route.params.id ?? "me"} />;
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
      />
      <div className="page-scroll" data-testid={`secondary-scroll-${route.pageId}`}>
        <div className="placeholder-card">
          <span className="page-id-badge page-id-badge--lg">{route.pageId}</span>
          <h2 className="placeholder-card__title">{route.title}（占位）</h2>
          <p className="placeholder-card__desc">{PLACEHOLDER_DESC[route.pageId]}</p>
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
    </section>
  );
}
