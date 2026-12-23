import { useEffect, useRef, useState, type ReactNode } from "react";

interface HoldConfirmButtonProps {
  /** 按住填满（默认 1.2s）才触发；普通点击/松开提前都不触发。 */
  onConfirm: () => void;
  disabled?: boolean;
  testId?: string;
  className?: string;
  holdMs?: number;
  children: ReactNode;
}

/**
 * 长按门控确认钮（1.0.16 补齐）：不可逆操作（删朋友/清数据/删动态等）
 * 必须按住填满进度才执行，防误触。键盘 Enter/空格按住同理。
 * 进度填充走 .hold-confirm.is-holding（social.css），时长 --hold-duration 同步。
 */
export function HoldConfirmButton({
  onConfirm,
  disabled,
  testId,
  className = "danger-button pressable hold-confirm",
  holdMs = 1200,
  children,
}: HoldConfirmButtonProps) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<number | null>(null);
  const fired = useRef(false);

  const clear = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  useEffect(() => clear, []);
  useEffect(() => {
    if (disabled) clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled]);

  const start = () => {
    if (disabled || timer.current != null) return;
    fired.current = false;
    setHolding(true);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      fired.current = true;
      setHolding(false);
      onConfirm();
    }, holdMs);
  };

  return (
    <button
      type="button"
      className={`${className}${holding ? " is-holding" : ""}`}
      style={{ ["--hold-duration" as string]: `${holdMs}ms` }}
      disabled={disabled}
      data-testid={testId}
      data-hold-confirm="true"
      title="按住确认"
      aria-label={typeof children === "string" ? `${children}（按住确认）` : undefined}
      onPointerDown={(e) => {
        e.preventDefault();
        start();
      }}
      onPointerUp={clear}
      onPointerLeave={clear}
      onPointerCancel={clear}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter" || e.key === " ") clear();
      }}
      onBlur={clear}
    >
      {children}
      <small className="hold-confirm__hint">按住确认</small>
    </button>
  );
}
