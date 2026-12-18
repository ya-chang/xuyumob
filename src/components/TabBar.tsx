import { Icon, type IconName } from "./Icon";
import { navigate, TABS, type TabKey } from "../lib/router";

/** 底部四 Tab：只在一级页渲染；键盘弹起时由 [data-keyboard="open"] 规则隐藏。 */
export function TabBar({ active }: { active: TabKey }) {
  return (
    <nav className="tabbar" aria-label="主导航" data-testid="tabbar">
      {TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <a
            key={tab.key}
            href={tab.path}
            className={`tabbar__item${isActive ? " is-active" : ""}`}
            aria-current={isActive ? "page" : undefined}
            data-testid={`tab-${tab.key}`}
            onClick={(event) => {
              event.preventDefault();
              navigate(tab.path);
            }}
          >
            <Icon name={tab.icon as IconName} size={24} />
            <span className="tabbar__label">{tab.label}</span>
          </a>
        );
      })}
    </nav>
  );
}