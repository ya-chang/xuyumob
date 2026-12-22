import { Suspense, lazy, type ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { goBack, type Route } from "../lib/router";

// 审计修复 B 组：二级页全部 React.lazy 代码分割——首屏只打 Tab 主页与壳，
// 二级页（含聊天页与其表情清单）首次进入时才从本地包加载对应 chunk。
// Tauri 本地资源加载无网络往返，回退态只是一闪而过的页头骨架；
// 回退保留 secondary-{pageId} 根节点与页头（返回键可用、标题唯一），
// 与真实页同 testid 口径，避免加载瞬间无返回路径。
const ChatPage = lazy(() => import("./ChatPage").then((m) => ({ default: m.ChatPage })));
const ProviderPage = lazy(() => import("./ProviderPage").then((m) => ({ default: m.ProviderPage })));
const NewFriendPage = lazy(() => import("./NewFriendPage").then((m) => ({ default: m.NewFriendPage })));
const FriendEditPage = lazy(() => import("./FriendEditPage").then((m) => ({ default: m.FriendEditPage })));
const FriendDetailPage = lazy(() => import("./FriendDetailPage").then((m) => ({ default: m.FriendDetailPage })));
const MeEditPage = lazy(() => import("./MeEditPage").then((m) => ({ default: m.MeEditPage })));
const MomentPublishPage = lazy(() => import("./MomentPages").then((m) => ({ default: m.MomentPublishPage })));
const MomentDetailPage = lazy(() => import("./MomentPages").then((m) => ({ default: m.MomentDetailPage })));
const MomentListPage = lazy(() => import("./MomentPages").then((m) => ({ default: m.MomentListPage })));
const AppearancePage = lazy(() => import("./AppearancePage").then((m) => ({ default: m.AppearancePage })));
const PluginCenterPage = lazy(() => import("./PluginCenterPage").then((m) => ({ default: m.PluginCenterPage })));
const SettingsPage = lazy(() => import("./SettingsPage").then((m) => ({ default: m.SettingsPage })));
const BackupPage = lazy(() => import("./BackupPage").then((m) => ({ default: m.BackupPage })));
const AboutPage = lazy(() => import("./AboutPage").then((m) => ({ default: m.AboutPage })));
const TokenspecPage = lazy(() => import("./TokenspecPage").then((m) => ({ default: m.TokenspecPage })));
const OnboardingPage = lazy(() => import("./OnboardingPage").then((m) => ({ default: m.OnboardingPage })));

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

const PLACEHOLDER_DESC: Record<string, string> = {};

interface SecondaryPageProps {
  route: SecondaryRoute;
}

/** 懒加载回退：页头 + 加载提示，返回路径与标题口径与真实页一致。 */
function SecondaryFallback({ route }: SecondaryPageProps): ReactElement {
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
        <div className="state-card" role="status" data-testid="secondary-loading">
          加载中…
        </div>
      </div>
    </section>
  );
}

function secondaryContent(route: SecondaryRoute): ReactElement | null {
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
  if (route.pageId === "P09") {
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
    return <TokenspecPage parentTab={route.parentTab} />;
  }
  if (route.pageId === "P00") {
    return <OnboardingPage />;
  }
  return null;
}

/** 二级页统一分发：P05–P16 全部接入真实页面（懒加载），占位仅兜底未知 pageId。 */
export function SecondaryPage({ route }: SecondaryPageProps) {
  const content = secondaryContent(route);
  if (content) {
    return <Suspense fallback={<SecondaryFallback route={route} />}>{content}</Suspense>;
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
          <h2 className="placeholder-card__title">{route.title}</h2>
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
