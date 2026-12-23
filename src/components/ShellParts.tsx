import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

interface PageHeaderProps {
  title: string;
  /** 传了 onBack 就显示返回按钮（二级页）。 */
  onBack?: () => void;
  right?: ReactNode;
  /** 顶栏下方的附加区（如占位搜索框），不滚动。 */
  children?: ReactNode;
  testId?: string;
}

/** 单页唯一标题栏：一级页大标题，二级页返回 + 标题。 */
export function PageHeader({ title, onBack, right, children, testId }: PageHeaderProps) {
  return (
    <header className={`page-header${onBack ? " page-header--secondary" : ""}`} data-testid={testId}>
      <div className="page-header__row">
        {onBack ? (
          <button type="button" className="icon-button" aria-label="返回" onClick={onBack} data-testid="back-button">
            <Icon name="chevron-left" size={22} />
          </button>
        ) : null}
        <h1 className={`page-header__title${onBack ? "" : " large-title"}`}>{title}</h1>
        {/* M8 插件挂点：顶栏动作区（PLUGIN_SLOT_IDS 注册表同源） */}
        <div className="page-header__right" data-plugin-slot="topbar.slot" hidden={!right}>
          {right}
        </div>
      </div>
      {children ? <div className="page-header__extra">{children}</div> : null}
    </header>
  );
}

interface EntryRowProps {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  badge?: string;
  onClick: () => void;
  testId?: string;
}

/** 占位入口行：只负责导航到二级页占位。 */
export function EntryRow({ icon, title, subtitle, badge, onClick, testId }: EntryRowProps) {
  return (
    <button type="button" className="entry-row group-row pressable" onClick={onClick} data-testid={testId}>
      <span className="entry-row__icon">{icon}</span>
      <span className="entry-row__text">
        <span className="entry-row__title">{title}</span>
        {subtitle ? <span className="entry-row__subtitle">{subtitle}</span> : null}
      </span>
      {badge ? <span className="page-id-badge">{badge}</span> : null}
      <Icon name="chevron-right" size={18} className="entry-row__chevron" />
    </button>
  );
}

/** 中性占位条：只撑起可滚动高度，用于验证 Tab 切换保留滚动位置，不含任何业务数据。 */
export function PlaceholderRows({ count, prefix }: { count: number; prefix: string }) {
  const rows = useMemo(() => Array.from({ length: count }, (_, i) => i), [count]);
  return (
    <div className="placeholder-rows" aria-hidden="true" data-testid={`${prefix}-placeholder-rows`}>
      {rows.map((i) => (
        <div className="placeholder-row" key={`placeholder-${i}`}>
          <span className="placeholder-row__avatar" />
          <span className="placeholder-row__lines">
            <span className="placeholder-row__line placeholder-row__line--wide" />
            <span className="placeholder-row__line" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** 刷新一次滚动容器以在测试中稳定模拟。 */
export function useScrollContainer() {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let last = false;
    const onScroll = () => {
      const next = el.scrollTop > 0;
      if (next !== last) {
        last = next;
        setScrolled(next);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  return { ref, scrolled };
}