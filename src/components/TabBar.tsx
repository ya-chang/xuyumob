import { useEffect, useState } from "react";
import { Icon, type IconName } from "./Icon";
import { PluginSlot } from "./PluginSlot";
import { socialApi } from "../lib/api";
import { navigate, TABS, type TabKey } from "../lib/router";

/** 底部四 Tab：只在一级页渲染；键盘弹起时由 [data-keyboard="open"] 规则隐藏。 */
export function TabBar({ active }: { active: TabKey }) {
  const [unread, setUnread] = useState(0);
  const [momentsDot, setMomentsDot] = useState(false);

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

  // 动态 Tab 新动态红点（M3 审计⑪ / 02 H7A）：最新动态时间晚于上次浏览即亮，零 Token。
  useEffect(() => {
    let alive = true;
    const LAST_SEEN = "xuyu.moments.lastSeen";
    if (active === "moments") {
      try {
        localStorage.setItem(LAST_SEEN, String(Date.now()));
      } catch {
        // 忽略
      }
      setMomentsDot(false);
      return;
    }
    socialApi
      .momentList(null, 1)
      .then((rows) => {
        if (!alive) return;
        let lastSeen = 0;
        try {
          lastSeen = Number(localStorage.getItem(LAST_SEEN) ?? 0) || 0;
        } catch {
          lastSeen = 0;
        }
        setMomentsDot(rows.length > 0 && rows[0].createdAt > lastSeen);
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
            className={`tab-item${isActive ? " tab-item--active" : ""}`}
            aria-current={isActive ? "page" : undefined}
            aria-label={
              tab.key === "messages" && unread > 0
                ? `${tab.label}，${unread} 条未读`
                : tab.key === "moments" && momentsDot
                  ? `${tab.label}，有新动态`
                  : tab.label
            }
            data-testid={`tab-${tab.key}`}
            onClick={(event) => {
              event.preventDefault();
              navigate(tab.path);
            }}
          >
            {tab.key === "moments" ? (
              // 定版 Demo 动态图标：光圈形（非图片框）
              <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 3.5v4M12 16.5v4M3.5 12h4M16.5 12h4M6 6l2.8 2.8M15.2 15.2 18 18M18 6l-2.8 2.8M8.8 15.2 6 18" />
              </svg>
            ) : (
              <Icon name={tab.icon as IconName} size={23} />
            )}
            {tab.key === "messages" && unread > 0 ? (
              // 06 Demo 硬规则：未读徽标数字 flex 居中（min-width 16px + padding）
              <span className="badge" data-testid="tab-messages-badge" aria-hidden="true">
                {unread > 99 ? "99+" : unread}
              </span>
            ) : null}
            {tab.key === "moments" && momentsDot ? (
              <span className="tab-item__dot" data-testid="tab-moments-dot" aria-hidden="true" />
            ) : null}
            <span className="tab-item__label">{tab.label}</span>
          </a>
        );
      })}
      <PluginSlot id="tabbar.slot" />
    </nav>
  );
}
