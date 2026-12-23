import React, { memo, useEffect, useState } from "react";
import { Icon, type IconName } from "./Icon";
import { PluginSlot } from "./PluginSlot";
import { socialApi } from "../lib/api";
import { useLang, type I18nKey } from "../lib/i18n";
import { navigate, TABS, type TabKey } from "../lib/router";

/** 底部四 Tab：只在一级页渲染；键盘弹起时由 [data-keyboard="open"] 规则隐藏。 */
export const TabBar = memo(function TabBar({ active }: { active: TabKey }) {
  const { t } = useLang();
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
    <nav className="tabbar" aria-label={t("tab.nav")} data-testid="tabbar" style={{ "--tab-index": Math.max(0, TABS.findIndex((x) => x.key === active)), "--tab-count": TABS.length } as React.CSSProperties}>
      <span className="tabbar__indicator" aria-hidden="true" />
      {TABS.flatMap((tab) => {
        // 定版 tabbar.slot：底栏「我的」之前，最多 1 个 Tab 形入口（限数/形状见 PluginSlot）；
        // 未装/停用/详情里关「显示在底栏」时不渲染，底栏恒为四项。
        const pluginTab =
          tab.key === "me" ? <PluginSlot key="tabbar.slot" id="tabbar.slot" /> : null;
        const isActive = tab.key === active;
        const label = t(`tab.${tab.key}` as I18nKey);
        return [
          pluginTab,
          <a
            key={tab.key}
            href={tab.path}
            className={`tab-item${isActive ? " tab-item--active" : ""}`}
            aria-current={isActive ? "page" : undefined}
            aria-label={
              tab.key === "messages" && unread > 0
                ? t("tab.unread", { label, n: unread })
                : tab.key === "moments" && momentsDot
                  ? t("tab.newMoments", { label })
                  : label
            }
            data-testid={`tab-${tab.key}`}
            onClick={(event) => {
              event.preventDefault();
              navigate(tab.path);
            }}
          >
            <Icon name={tab.icon as IconName} size={23} />
            {tab.key === "messages" && unread > 0 ? (
              // 06 Demo 硬规则：未读徽标数字 flex 居中（min-width 16px + padding）
              <span className="badge" data-testid="tab-messages-badge" aria-hidden="true">
                {unread > 99 ? "99+" : unread}
              </span>
            ) : null}
            {tab.key === "moments" && momentsDot ? (
              <span className="tab-item__dot" data-testid="tab-moments-dot" aria-hidden="true" />
            ) : null}
            <span className="tab-item__label">{label}</span>
          </a>,
        ];
      })}
    </nav>
  );
});
