import { useEffect, useState } from "react";
import { Icon, type IconName } from "./Icon";
import { socialApi } from "../lib/api";
import { navigate, TABS, type TabKey } from "../lib/router";

/** 底部四 Tab：只在一级页渲染；键盘弹起时由 [data-keyboard="open"] 规则隐藏。 */
export function TabBar({ active }: { active: TabKey }) {
  const [unread, setUnread] = useState(0);

  // 消息 Tab 未读总数角标（P01）：本地聚合会话未读，零 Token；Tab 切换时刷新。
  useEffect(() => {
    let alive = true;
    socialApi
      .conversationList()
      .then((list) => {
        if (!alive) return;
        setUnread(list.reduce((sum, c) => sum + (c.muted ? 0 : c.unread), 0));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [active]);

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
            <span className="tabbar__iconwrap">
              <Icon name={tab.icon as IconName} size={24} />
              {tab.key === "messages" && unread > 0 ? (
                <span className="tabbar__badge" data-testid="tab-messages-badge">
                  {unread > 99 ? "99+" : unread}
                </span>
              ) : null}
            </span>
            <span className="tabbar__label">{tab.label}</span>
          </a>
        );
      })}
    </nav>
  );
}
