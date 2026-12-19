import { useEffect } from "react";
import { TabBar } from "./components/TabBar";
import { useKeyboardWatcher } from "./hooks/useKeyboardWatcher";
import { api, backupApi } from "./lib/api";
import { TABS, useNav } from "./lib/router";
import { applyTheme, loadTheme } from "./lib/theme";
import { SecondaryPage } from "./pages/SecondaryPage";
import { TAB_CONTENT } from "./pages/TabPages";

export default function App() {
  useKeyboardWatcher();
  const { route, activeTab } = useNav();

  useEffect(() => {
    // P10：冷启动恢复主题（设计变量即时生效、持久化不丢）
    applyTheme(loadTheme());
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
        const copies = Number((await api.settingGet("backup.auto_copies").catch(() => null)) ?? "3") || 3;
        const days = Number((await api.settingGet("backup.auto_interval_days").catch(() => null)) ?? "7") || 7;
        await backupApi.autoRun(copies, days);
      } catch {
        // 启动静默失败：不打扰用户，下次启动再判
      }
    })();
  }, []);

  return (
    <div className="app-shell" data-route-kind={route.kind} data-active-tab={activeTab}>
      <main className="stage">
        {TABS.map((tab) => {
          const isActive = route.kind === "tab" && route.tab === tab.key;
          const Content = TAB_CONTENT[tab.key];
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
              <Content />
            </section>
          );
        })}
        {route.kind === "secondary" ? <SecondaryPage route={route} /> : null}
      </main>
      {route.kind === "tab" ? <TabBar active={route.tab} /> : null}
    </div>
  );
}
