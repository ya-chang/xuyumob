import { useId, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

/**
 * M5 一屏原则：次要设置统一折叠（默认收起），标题行点击展开；
 * 展开后区域独立滚动，不与页面滚动抢手势。
 */
export function FoldSection({
  title,
  children,
  defaultOpen = false,
  testId,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  testId?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <section className="fold-section" data-testid={testId}>
      <button
        type="button"
        className={`fold-header${open ? " fold-header--open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        <span>{title}</span>
        <Icon name="chevron-right" size={18} className="fold-header__chevron" />
      </button>
      {open ? (
        <div className="fold-body" id={bodyId}>
          {children}
        </div>
      ) : null}
    </section>
  );
}
