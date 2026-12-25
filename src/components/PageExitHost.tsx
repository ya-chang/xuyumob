import { useEffect, useState } from "react";
import {
  isExitActive,
  onReducedMotionChange,
  type PageExit,
} from "../lib/page-exit";
import type { Route } from "../lib/router";
import { SecondaryPage } from "../pages/SecondaryPage";

type SecondaryRoute = Extract<Route, { kind: "secondary" }>;

/**
 * 离场页宿主（优化版）：到期状态收在本组件内，280ms 到期卸载只重渲染
 * 本组件（返回 null），不连带 App 整树（常驻 Tab 面板/落点页）重渲染；
 * 原 stage 的 usePageExit 把状态放 App 且渲染期两次 setState。
 * 定时按 exit.until 的剩余时长走，与 router 吞没锁同一截止时刻；
 * 滑出中途开启 reduced-motion 立即卸载，不留静态残影盖落点页。
 */
export function PageExitHost({
  exit,
}: {
  exit: PageExit<SecondaryRoute> | null;
}) {
  const [expiredKey, setExpiredKey] = useState<string | null>(null);

  useEffect(() => {
    if (!exit) return;
    const expire = () => setExpiredKey(exit.key);
    const remaining = exit.until - performance.now();
    if (remaining <= 0) {
      expire();
      return;
    }
    const timer = window.setTimeout(expire, remaining);
    const off = onReducedMotionChange((reduced) => {
      if (reduced) expire();
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [exit]);

  if (!exit || expiredKey === exit.key || !isExitActive(exit)) return null;
  return (
    <div
      key={exit.key}
      className="page-push-host is-exiting"
      data-testid="page-push-exiting"
      // inert 已含不可点/不可聚焦/移出无障碍树，不再叠 aria-hidden；
      // pointer-events 由 CSS 关，触摸穿透落点页。
      inert={true}
    >
      <SecondaryPage route={exit.route} />
    </div>
  );
}
