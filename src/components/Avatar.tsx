/** 共用头像/长按组件（审计修复 B 组自 TabPages 抽出，断 Tab↔二级页循环依赖，
 * 使动态等二级页可真正懒加载出首屏包）。 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

// 定版 Demo 头像色板（muted 蓝灰/灰紫/橄榄/灰绿）：按网名 hash 稳定取色，白字。
const AVATAR_COLORS = ["#5f7186", "#4e5f75", "#7a6872", "#7d7461", "#64755f", "#5c6a84"] as const; // 白字均 ≥4.5:1
/** 全 App 唯一头像取色（列表/聊天/动态同名同色，勿在各页另设色板）。 */
export function avatarColor(name: string): string {
  const key = name.trim();
  if (key === "我") return "#4e5f75"; // Demo me-ava
  let hash = 0;
  for (const ch of key) hash = (hash * 109 + (ch.codePointAt(0) ?? 0)) >>> 0;
  hash ^= hash >> 11;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}
function avatarRadius(size: number): number {
  if (size >= 60) return 16;
  if (size >= 44) return 14;
  return 10;
}

export function Avatar({ src, name, size = 48 }: { src?: string | null; name: string; size?: number }) {
  // UI 重做轮 M6U-B：图片 onError 兜底——加载失败降级为首字占位，不显破图
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    return (
      <img
        src={src}
        alt=""
        className="avatar"
        style={{ width: size, height: size, borderRadius: `var(--avatar-radius-override, ${avatarRadius(size)}px)` }}
        onError={() => setBroken(true)}
      />
    );
  }
  const ch = name.trim().slice(0, 1) || "友";
  return (
    <span
      className="avatar avatar--placeholder"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.4),
        borderRadius: `var(--avatar-radius-override, ${avatarRadius(size)}px)`,
        background: avatarColor(name),
        color: "#fff",
      }}
      aria-hidden="true"
    >
      {ch}
    </span>
  );
}

/** 长按菜单（定版 Demo：550ms 触发、移动 >10px 取消、触发后抑制随之而来的 click 防误导航）。 */
export function useLongPress(onLongPress: () => void) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const firedUntil = useRef(0);
  const cancel = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };
  // 批次C-25：卸载清 timer，长按不泄漏到已卸载行（删行/切 Tab 后不误弹菜单）
  useEffect(() => cancel, []);
  const fire = () => {
    // 双触发守卫：长按 timer 与 contextmenu（安卓长按常两者都来）只认第一次
    if (Date.now() < firedUntil.current) return;
    firedUntil.current = Date.now() + 700;
    onLongPress();
  };
  return {
    handlers: {
      onPointerDown: (e: ReactPointerEvent) => {
        cancel();
        start.current = { x: e.clientX, y: e.clientY };
        timer.current = window.setTimeout(fire, 550);
      },
      onPointerMove: (e: ReactPointerEvent) => {
        if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerLeave: cancel,
      onPointerCancel: cancel,
    },
    shouldSuppressClick: () => Date.now() < firedUntil.current,
    fire,
  };
}

/** 可点 + 长按出菜单的行容器（键盘 Enter/Space 可达，长按后不误触点按）。 */
export function LongPressable({
  className,
  testId,
  ariaLabel,
  onClick,
  onLongPress,
  nested = false,
  children,
}: {
  className: string;
  testId?: string;
  ariaLabel?: string;
  onClick: () => void;
  onLongPress: () => void;
  /** 内含真按钮（点赞/图片/详情）时卡本身不作 button，避免嵌套交互与重复焦点 */
  nested?: boolean;
  children: ReactNode;
}) {
  const lp = useLongPress(onLongPress);
  return (
    <div
      className={className}
      role={nested ? undefined : "button"}
      tabIndex={nested ? undefined : 0}
      data-testid={testId}
      aria-label={nested ? undefined : ariaLabel}
      {...lp.handlers}
      onClick={() => {
        if (!lp.shouldSuppressClick()) onClick();
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        lp.fire();
      }}
    >
      {children}
    </div>
  );
}

