import { useEffect, useRef, useState } from "react";
import { TabBar } from "./components/TabBar";
import { useKeyboardWatcher } from "./hooks/useKeyboardWatcher";
import { api, backupApi } from "./lib/api";
import { HOME_PATH, TABS, handleSystemBack, navigate, useNav } from "./lib/router";
import { pageInstanceKey } from "./lib/page-exit";
import { PageExitHost } from "./components/PageExitHost";
import { useToast } from "./hooks/useToast";
import { applyCustomCss, applyTheme, loadTheme, reconcileThemePacks, saveTheme } from "./lib/theme";
import { backfillOnboardingFlag, onboardingDone, shouldSkipOnboarding } from "./lib/onboarding";
import { SecondaryPage, preloadSecondaryPages } from "./pages/SecondaryPage";
import { TAB_CONTENT } from "./pages/TabPages";

export default function App() {
  useKeyboardWatcher();
  const nav = useNav();
  const { route, activeTab } = nav;
  const [exitToast, setExitToast] = useToast(2000);

  // 系统返回手势接管（1.0.18）：注册 onBackButtonPress 后 Tauri 回调恒
  // enabled，系统不再在 Tab 栈底直接 finish；统一走 handleSystemBack
  // （弹层→守卫→退栈→回消息 Tab→双击退出）。非 Tauri 环境（浏览器预览/
  // 桌面无此事件）动态 import 失败静默，popstate 旧链仍兜底。
  useEffect(() => {
    let listener: { unregister: () => Promise<void> } | null = null;
    let alive = true;
    void (async () => {
      try {
        const app = await import("@tauri-apps/api/app");
        const l = await app.onBackButtonPress(() => {
          handleSystemBack({
            onExitHint: () => setExitToast("再滑一次退出絮语"),
            exit: () => void app.exit(0).catch(() => undefined),
          });
        });
        if (alive) listener = l;
        else void l.unregister().catch(() => undefined);
      } catch {
        // 无 Tauri 运行时：不接管，保留浏览器历史返回
      }
    })();
    return () => {
      alive = false;
      void listener?.unregister().catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只注册一次，setExitToast 为稳定回调
  }, []);

  // M5 修复轮 P1-18：懒挂载——启动只挂载当前 Tab，其余首次进入后保持挂载
  // （旧启动四 Tab 全挂载，首屏做四个页面的初始化；挂载后保留滚动位置语义不变）。
  const [visited, setVisited] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (route.kind === "tab") {
      setVisited((v) => (v[route.tab] ? v : { ...v, [route.tab]: true }));
    }
  }, [route]);

  // 首次启动引导（Demo onboarding 屏）：本地标记为同步快路径——已完成直达消息，
  // 并把完成态回填后端 settings（旧版只写 localStorage，备份带不走）；
  // 本地无标记时再查 settings/已有数据（重装恢复备份、老数据均跳过引导），
  // 仅全新安装（无标记、仅种子朋友、无服务商）才进引导；读取失败默认不打扰。
  useEffect(() => {
    if (route.kind !== "tab" || route.tab !== "messages" || window.location.pathname !== HOME_PATH) return;
    if (onboardingDone()) {
      void backfillOnboardingFlag();
      return;
    }
    let alive = true;
    void shouldSkipOnboarding().then((skip) => {
      // 判定期间用户已离开首页则不抢导航
      if (alive && !skip && window.location.pathname === HOME_PATH) navigate("/onboarding");
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅冷启动判定一次引导，route 变化不重复触发
  }, []);

  // 二级页 chunk 空闲预加载：首次点开模块不再白屏等懒加载（见 SecondaryPage）
  useEffect(() => {
    preloadSecondaryPages();
  }, []);

  useEffect(() => {
    // P10：冷启动恢复主题（设计变量即时生效、持久化不丢）
    applyTheme(loadTheme());

    // M8 双层扩展：启动恢复自定义 CSS 层（最高优先级层，设置来源 theme.customCss）
    void api
      .settingGet("theme.customCss")
      .then((css) => applyCustomCss(css))
      .catch(() => undefined);

// M5 修复轮 P1-33：主题进备份——settings 表为备份载体；重装/备份恢复后
// localStorage 为空时从 settings 回填主题（旧主题只存 localStorage，恢复即丢）。
void api
  .settingGet("xuyu.theme")
  .then((raw) => {
    if (!raw || localStorage.getItem("xuyu.theme")) return;
    try {
      saveTheme(JSON.parse(raw));
    } catch {
      // 配置损坏忽略
    }
  })
  .catch(() => undefined)
  .finally(() => {
    // 主题包对账自愈：cssVars 快照与后端插件登记对齐（卸载/停用幽灵清理、
    // 已启用包补应用、更新后变量刷新）；回填完成后再跑，防恢复的旧快照
    // 盖掉对账结果。读不到登记时 reconcile 内部不动现状。
    void reconcileThemePacks().catch(() => undefined);
  });
  }, []);

  useEffect(() => {
    // 冷启动口径：首帧绘制完成后打点，供真机测量脚本读取。
    const raf1 = requestAnimationFrame(() => {
      const raf2 = requestAnimationFrame(() => {
        performance.mark("xuyu:interactive");
        (window as unknown as { __XUYU_READY__?: boolean }).__XUYU_READY__ = true;
      });
      (window as unknown as { __XUYU_RAF2__?: number }).__XUYU_RAF2__ = raf2;
    });
    return () => cancelAnimationFrame(raf1);
  }, []);

  useEffect(() => {
    // M5-0.4：App 启动时判定一次自动备份时机（纯本地零 Token，不只在进设置页时判定）
    void (async () => {
      try {
        const enabled = await api.settingGet("backup.auto_enabled").catch(() => null);
        if (enabled !== "1") return;
        // 1.0.16 简洁：备份份数/频率设置删，固定留 3 份、间隔 7 天，不再读旧键。
        await backupApi.autoRun(3, 7);
      } catch {
        // 启动静默失败：不打扰用户，下次启动再判
      }
    })();
  }, []);

  // 退出自动备份（补齐轮 B）：backup.auto_on_exit 开时，切后台/关页面触发一次
  // autoRun(5, 0)（留最近 5 份、不按间隔判定）。hidden→pagehide→beforeunload
  // 常连发，靠节流+在途标记防重复；visibilitychange 最早触发，给异步落盘留时间。
  const exitBackupRef = useRef<{ lastAt: number; inFlight: boolean }>({ lastAt: 0, inFlight: false });
  useEffect(() => {
    const maybeBackupOnExit = () => {
      const st = exitBackupRef.current;
      const now = Date.now();
      if (st.inFlight || now - st.lastAt < 60_000) return;
      st.inFlight = true;
      void (async () => {
        try {
          const on = await api.settingGet("backup.auto_on_exit").catch(() => null);
          if (on !== "1") return;
          st.lastAt = Date.now();
          await backupApi.autoRun(5, 0);
        } catch {
          // 退出静默失败：不打扰用户，下次退出/启动再判
        } finally {
          st.inFlight = false;
        }
      })();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") maybeBackupOnExit();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", maybeBackupOnExit);
    window.addEventListener("beforeunload", maybeBackupOnExit);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", maybeBackupOnExit);
      window.removeEventListener("beforeunload", maybeBackupOnExit);
    };
  }, []);

  return (
    <div className="app-shell" data-route-kind={route.kind} data-active-tab={activeTab}>
      <main className="stage">
        {TABS.map((tab) => {
          const isActive = route.kind === "tab" && route.tab === tab.key;
          const Content = TAB_CONTENT[tab.key];
          // M5 修复轮 P1-18：懒挂载——未访问过的 Tab 不渲染（首次进入后保持挂载）。
          const mounted = isActive || visited[tab.key] === true;
          return (
            <section
              key={tab.key}
              className="tab-panel"
              data-tab={tab.key}
              data-active={isActive ? "true" : "false"}
              aria-hidden={!isActive}
              // 非激活 Tab 保持挂载（保留滚动位置），用 inert 隔离交互与无障碍树
              inert={isActive ? undefined : true}
            >
              {mounted ? <Content /> : null}
            </section>
          );
        })}
        {route.kind === "secondary" ? (
          <div
            key={pageInstanceKey(route, nav.seq)}
            // 入场只挂前进/冷启动；返回落点的二级页静态垫在离场页下层。
            // 宿主 key 含 seq，离场时同一 key 转入 PageExitHost，子树不重挂载。
            className={nav.direction === "pop" ? "page-push-host" : "page-push-host is-entering"}
            data-testid="page-push-host"
          >
            <SecondaryPage route={route} />
          </div>
        ) : null}
        <PageExitHost exit={nav.exit} />
      </main>
      {route.kind === "tab" ? <TabBar active={route.tab} /> : null}
      {exitToast ? (
        <div className="toast" role="status" data-testid="exit-toast">
          {exitToast}
        </div>
      ) : null}
    </div>
  );
}
