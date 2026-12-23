import { useEffect, useRef, useState } from "react";

/**
 * segmented 滑块（1.0.16 补齐）：放在 .segmented 容器内作首个子元素，
 * 实测当前 active 项的 offsetLeft/offsetWidth 定位（不等宽/横滚也准），
 * active 变化时靠 CSS transition 滑动。无 active 时隐藏。
 */
export function SegmentedThumb() {
  const ref = useRef<HTMLSpanElement>(null);
  const [geo, setGeo] = useState<{ left: number; width: number } | null>(null);
  // 首帧定位禁 transition（1.0.18 模块A）：首测几何落定并过一帧后才开滑动，
  // 否则 thumb 从 0 宽生长滑到首项。CSS 契约 .is-placing{transition:none}。
  const [placed, setPlaced] = useState(false);
  useEffect(() => {
    if (!geo || placed) return;
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => setPlaced(true)),
    );
    return () => cancelAnimationFrame(id);
  }, [geo, placed]);

  useEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const measure = () => {
      const active = parent.querySelector<HTMLElement>(
        ".segmented__item.is-active, .segmented__item.segmented__item--active",
      );
      if (!active) {
        setGeo(null);
        return;
      }
      setGeo({ left: active.offsetLeft, width: active.offsetWidth });
    };
    measure();
    const mo = new MutationObserver(measure);
    mo.observe(parent, { attributes: true, attributeFilter: ["class"], subtree: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(parent);
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
  }, []);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={`segmented__thumb ${placed ? "is-placed" : "is-placing"}`}
      style={
        geo
          ? { left: geo.left, width: geo.width, opacity: 1 }
          : { left: 3, width: 0, opacity: 0 }
      }
    />
  );
}
