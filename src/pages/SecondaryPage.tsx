import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { goBack, type Route } from "../lib/router";
import { AboutPage } from "./AboutPage";
import { BackupPage } from "./BackupPage";
import { AppearancePage } from "./AppearancePage";
import { ChatPage } from "./ChatPage";
import { FriendDetailPage } from "./FriendDetailPage";
import { FriendEditPage } from "./FriendEditPage";
import { MeEditPage } from "./MeEditPage";
import { MomentDetailPage, MomentListPage, MomentPublishPage } from "./MomentPages";
import { NewFriendPage } from "./NewFriendPage";
import { OnboardingPage } from "./OnboardingPage";
import { PluginCenterPage } from "./PluginCenterPage";
import { ProviderPage } from "./ProviderPage";
import { SettingsPage } from "./SettingsPage";
import { TokenspecPage } from "./TokenspecPage";

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

const PLACEHOLDER_DESC: Record<string, string> = {
  P13: "数据备份：导出、恢复与快照回滚。",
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
  if (route.pageId === "P10") {
    return <AppearancePage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P11") {
    return <PluginCenterPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P14") {
    return <SettingsPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P13") {
    return <BackupPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P15") {
    return <AboutPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P16") {
    return <TokenspecPage />;
  }
  if (route.pageId === "P00") {
    return <OnboardingPage />;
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
          <p className="placeholder-card__desc">{PLACEHOLDER_DESC[route.pageId] ?? "此页面尚未开放。"}</p>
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
