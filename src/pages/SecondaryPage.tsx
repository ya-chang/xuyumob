import { Suspense, lazy, useEffect, useState, type ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { goBack, type Route } from "../lib/router";

// 二级页全部 React.lazy 代码分割——首屏只打 Tab 主页与壳；
// chunk 加载函数单列 LOADERS，lazy 与空闲预加载共用同一 import 说明符，
// 预加载命中的就是进入时要用的 chunk，不产生第二份。
// 回退保留 secondary-{pageId} 根节点与页头（返回键可用、标题唯一），
// 与真实页同 testid 口径，避免加载瞬间无返回路径。
const LOADERS = {
  ChatPage: () => import("./ChatPage"),
  ProviderPage: () => import("./ProviderPage"),
  NewFriendPage: () => import("./NewFriendPage"),
  FriendEditPage: () => import("./FriendEditPage"),
  FriendDetailPage: () => import("./FriendDetailPage"),
  MeEditPage: () => import("./MeEditPage"),
  MomentPages: () => import("./MomentPages"),
  AppearancePage: () => import("./AppearancePage"),
  PluginCenterPage: () => import("./PluginCenterPage"),
  SettingsPage: () => import("./SettingsPage"),
  BackupPage: () => import("./BackupPage"),
  AboutPage: () => import("./AboutPage"),
  OnboardingPage: () => import("./OnboardingPage"),
};

const ChatPage = lazy(() => LOADERS.ChatPage().then((m) => ({ default: m.ChatPage })));
const ProviderPage = lazy(() => LOADERS.ProviderPage().then((m) => ({ default: m.ProviderPage })));
const NewFriendPage = lazy(() => LOADERS.NewFriendPage().then((m) => ({ default: m.NewFriendPage })));
const FriendEditPage = lazy(() => LOADERS.FriendEditPage().then((m) => ({ default: m.FriendEditPage })));
const FriendDetailPage = lazy(() => LOADERS.FriendDetailPage().then((m) => ({ default: m.FriendDetailPage })));
const MeEditPage = lazy(() => LOADERS.MeEditPage().then((m) => ({ default: m.MeEditPage })));
const MomentPublishPage = lazy(() => LOADERS.MomentPages().then((m) => ({ default: m.MomentPublishPage })));
const MomentDetailPage = lazy(() => LOADERS.MomentPages().then((m) => ({ default: m.MomentDetailPage })));
const MomentListPage = lazy(() => LOADERS.MomentPages().then((m) => ({ default: m.MomentListPage })));
const AppearancePage = lazy(() => LOADERS.AppearancePage().then((m) => ({ default: m.AppearancePage })));
const PluginCenterPage = lazy(() => LOADERS.PluginCenterPage().then((m) => ({ default: m.PluginCenterPage })));
const SettingsPage = lazy(() => LOADERS.SettingsPage().then((m) => ({ default: m.SettingsPage })));
const BackupPage = lazy(() => LOADERS.BackupPage().then((m) => ({ default: m.BackupPage })));
const AboutPage = lazy(() => LOADERS.AboutPage().then((m) => ({ default: m.AboutPage })));
const OnboardingPage = lazy(() => LOADERS.OnboardingPage().then((m) => ({ default: m.OnboardingPage })));

/** 空闲预加载全部二级页 chunk（App 冷启动后调一次）：本地包无网络往返，
 * 逐个顺序 import 不抢首屏；失败静默，进入时 lazy 正常重试。 */
let preloadStarted = false;
export function preloadSecondaryPages(): void {
  if (preloadStarted) return;
  preloadStarted = true;
  const run = () => {
    void (async () => {
      for (const load of Object.values(LOADERS)) {
        try {
          await load();
        } catch {
          // 预加载失败不影响进入时加载
        }
      }
    })();
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 3000 });
  } else {
    window.setTimeout(run, 1500);
  }
}

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

interface SecondaryPageProps {
  route: SecondaryRoute;
}

/** 同构骨架：与目标页同骨架（顶栏真实渲染 + 正文灰块），纯白底发丝线，
 * 不出现「加载中」纯文字；灰块微光动画见 shell.css .page-skeleton。 */
function SkeletonBody({ pageId }: { pageId: string }): ReactElement {
  if (pageId === "P05") {
    // 聊天页：左右气泡行 + 底部输入胶囊
    return (
      <div className="page-skeleton page-skeleton--chat" aria-hidden="true">
        <div className="page-skeleton__msgs">
          <span className="page-skeleton__bubble page-skeleton__bubble--other" />
          <span className="page-skeleton__bubble page-skeleton__bubble--self" />
          <span className="page-skeleton__bubble page-skeleton__bubble--other page-skeleton__bubble--short" />
        </div>
        <span className="page-skeleton__composer" />
      </div>
    );
  }
  // 列表/设置类二级页：分组卡 + 行（头像圆 + 双行灰条）
  return (
    <div className="page-skeleton" aria-hidden="true">
      {[3, 2, 2].map((rows, g) => (
        <div className="page-skeleton__card" key={g}>
          {Array.from({ length: rows }, (_, i) => (
            <div className="page-skeleton__row" key={i}>
              <span className="page-skeleton__avatar" />
              <span className="page-skeleton__lines">
                <span className="page-skeleton__line page-skeleton__line--wide" />
                <span className="page-skeleton__line" />
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** 懒加载回退：真实页头 + 延迟骨架，返回路径与标题口径与真实页一致。
 * 闪屏修复（1.0.18）：fallback 不挂 page-push——骨架页与真页是两个节点，
 * 各跑一次入场动画会「闪骨架再回透明重淡入」；入场只由真页跑一次。
 * 骨架延迟 150ms 才显：预加载命中的 chunk 很快就绪，短闪比等更像故障；
 * 延迟期内只有真页头+白底，快加载直接出内容、慢加载才出骨架。 */
function SecondaryFallback({ route }: SecondaryPageProps): ReactElement {
  const [showSkeleton, setShowSkeleton] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setShowSkeleton(true), 150);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <section
      // page-fallback：CSS 契约去动画+骨架不叠加 CSS 延迟（延迟已由上方逻辑管）
      className="secondary-page page-fallback"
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
        {showSkeleton ? (
          <div role="status" aria-label="加载中" data-testid="secondary-loading">
            <SkeletonBody pageId={route.pageId} />
          </div>
        ) : null}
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
  if (route.pageId === "P00") {
    return <OnboardingPage />;
  }
  return null;
}

/** 二级页统一分发：P05–P15 全部接入真实页面（懒加载），占位仅兜底未知 pageId。 */
export function SecondaryPage({ route }: SecondaryPageProps) {
  const content = secondaryContent(route);
  if (content) {
    return <Suspense fallback={<SecondaryFallback route={route} />}>{content}</Suspense>;
  }
  return (
    <section
      className="secondary-page page-push"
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
          <p className="placeholder-card__desc">此页面尚未开放。</p>
        </div>
        <button
          type="button"
          className="ghost-button pressable"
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
