/**
 * 统一底部弹层（UI 重做轮 M6U-A）。
 * 全仓唯一 sheet 实现：贴底满宽、顶部圆角、安全区、标题横排、role=dialog/aria-modal、
 * 打开移焦关闭还焦、Escape/遮罩关闭。禁止再手写 sheet-mask > sheet 结构。
 * 规则来源：shadcn「Dialog/Sheet 必须有 Title」、web-design-guidelines「overscroll-behavior:
 * contain in modals/drawers/sheets」「Sticky overlays must not cover the focused element」、
 * frontend-ui-engineering「Focus Management / ARIA Labels」。
 */
import { useEffect, useId, useRef, type ReactNode } from "react";

export function Sheet(props: {
  title: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  /** 供 ui-audit / 测试定位的 data-testid（挂在遮罩层根节点） */
  testId?: string;
  /** 表单类弹层用高版（86vh），菜单类用默认（62vh） */
  tall?: boolean;
  /** 危险确认弹层传 false：点遮罩不关闭，必须显式选择（S2 1.3 浮层规则） */
  closeOnMask?: boolean;
}) {
  const { title, onClose, children, testId, tall, closeOnMask = true } = props;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  // 打开移焦：记录触发元素，焦点进面板；关闭还焦
  useEffect(() => {
    restoreRef.current = (document.activeElement as HTMLElement) ?? null;
    panelRef.current?.focus();
    return () => {
      const el = restoreRef.current;
      if (el && typeof el.focus === "function" && document.contains(el)) el.focus();
    };
  }, []);

  // Escape 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // M7：Tab 焦点陷阱（frontend-ui-engineering Focus Management / shadcn Dialog 口径），
  // Shift+Tab 从首个元素回环到末个，焦点不会逸出到遮罩后的页面。
  useEffect(() => {
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || active === panel || !panel.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onTab);
    return () => document.removeEventListener("keydown", onTab);
  }, []);

  return (
    <div
      className="sheet-mask"
      data-testid={testId}
      onClick={closeOnMask ? onClose : undefined}
    >
      <div
        ref={panelRef}
        className={tall ? "sheet sheet--tall" : "sheet"}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" aria-hidden="true" />
        <h2 className="sheet__title" id={titleId}>
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
