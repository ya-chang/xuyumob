/**
 * 统一底部弹层（UI 重做轮 M6U-A）。
 * 全仓唯一 sheet 实现：贴底满宽、顶部圆角、安全区、标题横排、role=dialog/aria-modal、
 * 打开移焦关闭还焦、Escape/遮罩关闭。禁止再手写 sheet-mask > sheet 结构。
 * 形态标注（定版一屏原则）：菜单/表单类抽屉走本 Sheet；附件/表情面板、设置分组折叠、
 * 分段切换为内联展开形态（保留，不改抽屉），与 Sheet 互斥、关闭即不可见。
 * 规则来源：shadcn「Dialog/Sheet 必须有 Title」、web-design-guidelines「overscroll-behavior:
 * contain in modals/drawers/sheets」「Sticky overlays must not cover the focused element」、
 * frontend-ui-engineering「Focus Management / ARIA Labels」。
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { registerBackInterceptor, suppressNextPopstate } from "../lib/router";

/** 抽屉栈：嵌套时只有最上层响应 Esc/Tab（Demo：Esc 先关最上层）。 */
const sheetStack: symbol[] = [];
/** 栈从空到首个弹层时保存的 body overflow，栈清空时还原（嵌套乱序关闭也不残留 hidden）。 */
let savedBodyOverflow: string | null = null;
/** Tab 层（depth=0）抽屉自压历史条目计数：系统返回才有条目可弹、只关抽屉不退出。
 * 二级页已有历史条目，靠 router 返回拦截 + 补条目，不自压（免得离开确认的
 * forceLeave 多弹一层）。嵌套在已压栈抽屉之上时同样自压，逐层关。 */
let pushedSheetCount = 0;
let sheetEntrySeq = 0;
/** UI 关闭后待消费的自压条目：同帧关旧开新（菜单→子抽屉）时新抽屉复用该条目，
 * 不做 history.back() 与 pushState 的竞态。 */
let pendingSheetEntry: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;

function historyDepth(): number {
  const s = window.history.state as { depth?: unknown } | null;
  return s && typeof s.depth === "number" ? s.depth : 0;
}
function currentSheetEntry(): string | null {
  const s = window.history.state as { sheetEntry?: unknown } | null;
  return s && typeof s.sheetEntry === "string" ? s.sheetEntry : null;
}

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
  /** 异步进行中传 true：遮罩/Esc/系统返回都不关（防关了还在跑、完成又跳页），
   * 按钮侧的 disabled 由调用方同步给。 */
  closeDisabled?: boolean;
}) {
  const { title, onClose, children, testId, tall, closeOnMask = true, closeDisabled = false } = props;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // 批次C-26：离场动画——Sheet 自行发起的关闭（×/遮罩/Esc/抓手下拉/系统返回）
  // 先播 160ms 下滑再真关；子按钮直接调父级 setState 的路径不受影响。
  // prefers-reduced-motion 时立即关。重复触发只认第一次。
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const requestClose = () => {
    if (closingRef.current || closeDisabledRef.current) return;
    closingRef.current = true;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) { onCloseRef.current(); return; }
    setClosing(true);
    window.setTimeout(() => onCloseRef.current(), 160);
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  // 抓手拖拽：下拉跟手，>80px 关闭，<80 回弹
  const [dragY, setDragY] = useState(0);
  const dragStart = useRef<number | null>(null);

  const stackIdRef = useRef<symbol | null>(null);
  if (stackIdRef.current === null) stackIdRef.current = Symbol("sheet");

  // 打开移焦：记录触发元素，焦点落第一个非危险控件（Demo 定版：删除/清空类
  // 抽屉不默认聚焦确认键）；无可用控件才落面板。关闭还焦（仅当触发元素仍可见）。
  useEffect(() => {
    const id = stackIdRef.current!;
    sheetStack.push(id);
    restoreRef.current = (document.activeElement as HTMLElement) ?? null;
    const panel = panelRef.current;
    const focusables = panel
      ? Array.from(
          panel.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.getClientRects().length > 0)
      : [];
    const isDanger = (el: HTMLElement) =>
      el.dataset.danger === "true" || /danger/.test(el.className || "");
    const target =
      focusables.find((el) => el.dataset.autofocus === "true") ??
      focusables.find((el) => !isDanger(el) && !el.classList.contains("sheet__close")) ??
      panel;
    target?.focus();
    if (sheetStack.length === 1) savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // 批次C-26 背景 inert：遮罩各层祖先的兄弟节点全部 inert（移出 Tab 序与无障碍树），
    // 已 inert 的不记录、卸载只还原自己加的；toast 不 inert（队列提示仍可读，不挡点击靠 CSS）。
    const mask = panel?.parentElement ?? null;
    const inerted: HTMLElement[] = [];
    let node: HTMLElement | null = mask;
    while (node && node !== document.body) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sib of Array.from(parent.children)) {
        if (sib === node || !(sib instanceof HTMLElement)) continue;
        if (sib.classList.contains("toast") || sib.classList.contains("sheet-mask")) continue;
        if (!sib.hasAttribute("inert")) { sib.setAttribute("inert", ""); inerted.push(sib); }
      }
      node = parent;
    }
    return () => {
      const i = sheetStack.indexOf(id);
      if (i >= 0) sheetStack.splice(i, 1);
      if (sheetStack.length === 0) {
        document.body.style.overflow = savedBodyOverflow ?? "";
        savedBodyOverflow = null;
      }
      for (const el2 of inerted) el2.removeAttribute("inert");
      const el = restoreRef.current;
      if (el && typeof el.focus === "function" && document.contains(el) && el.getClientRects().length > 0)
        el.focus();
    };
  }, []);

  // Escape 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (sheetStack[sheetStack.length - 1] !== stackIdRef.current) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        requestCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // 系统返回先关顶层抽屉（router 拦截栈，handleSystemBack 第一优先级；
  // closeDisabled 返回 true 吞掉且不消费任何条目，可重复连滑不退出）。
  // Tab 层自压条目保留：onBackButtonPress 未注册成功时 popstate 旧链兜底，
  // 接管成功时 UI 关闭消费自压条目的路径不变。
  useEffect(() => {
    const unregister = registerBackInterceptor(() => {
      if (closeDisabledRef.current) return true; // 异步中：吞掉返回，不关也不退页
      requestCloseRef.current();
      return true;
    });
    let pushedId: string | null = null;
    if (pendingSheetEntry && currentSheetEntry() === pendingSheetEntry.id) {
      // 同帧关旧开新：复用旧抽屉的自压条目（改记新 id），不退不压
      clearTimeout(pendingSheetEntry.timer);
      pushedId = `sheet-${++sheetEntrySeq}`;
      window.history.replaceState(
        { ...(window.history.state as object), sheetEntry: pushedId },
        "",
        window.location.pathname,
      );
      pendingSheetEntry = null;
    } else if (historyDepth() === 0 || pushedSheetCount > 0) {
      pushedId = `sheet-${++sheetEntrySeq}`;
      window.history.pushState(
        { xuyu: true, depth: historyDepth() + 1, sheetEntry: pushedId },
        "",
        window.location.pathname,
      );
    }
    if (pushedId) pushedSheetCount += 1;
    return () => {
      unregister();
      if (!pushedId) return;
      pushedSheetCount -= 1;
      if (currentSheetEntry() !== pushedId) return; // 已导航/系统返回弹出，条目不在栈顶
      // UI 关闭：延迟一帧消费自压条目，同帧有新抽屉则由其复用
      const id = pushedId;
      const timer = setTimeout(() => {
        if (pendingSheetEntry?.id !== id) return;
        pendingSheetEntry = null;
        if (currentSheetEntry() === id) {
          suppressNextPopstate();
          window.history.back();
        }
      }, 0);
      pendingSheetEntry = { id, timer };
    };
  }, []);

  // M7：Tab 焦点陷阱（frontend-ui-engineering Focus Management / shadcn Dialog 口径），
  // Shift+Tab 从首个元素回环到末个，焦点不会逸出到遮罩后的页面。
  useEffect(() => {
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      if (sheetStack[sheetStack.length - 1] !== stackIdRef.current) return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getClientRects().length > 0 || el === document.activeElement);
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

  const depth = Math.max(0, sheetStack.indexOf(stackIdRef.current));
  return (
    <div
      className={`sheet-mask${closing ? " sheet-mask--closing" : ""}`}
      data-testid={testId}
      data-sheet-depth={depth}
      onClick={closeOnMask && !closeDisabled ? requestClose : undefined}
    >
      <div
        ref={panelRef}
        className={`${tall ? "sheet sheet--tall" : "sheet"}${closing ? " sheet--closing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="sheet__grab"
          aria-hidden="true"
          onPointerDown={(e) => { dragStart.current = e.clientY; }}
          onPointerMove={(e) => {
            if (dragStart.current == null) return;
            setDragY(Math.max(0, e.clientY - dragStart.current));
          }}
          onPointerUp={() => {
            if (dragY > 80) requestClose();
            setDragY(0);
            dragStart.current = null;
          }}
          onPointerCancel={() => { setDragY(0); dragStart.current = null; }}
        />
        <div className="sheet__head">
          <h2 className="sheet__title" id={titleId}>
            {title}
          </h2>
          <button
            type="button"
            className="icon-button sheet__close pressable"
            aria-label="关闭"
            data-testid={testId ? `${testId}-close` : undefined}
            disabled={closeDisabled}
            onClick={requestClose}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="sheet__body">{children}</div>
      </div>
    </div>
  );
}
