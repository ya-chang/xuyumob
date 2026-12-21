import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 全站统一 Toast：每次触发都重置自动消失定时器。
 * 旧实现各页自写：多页只有 setToast 没有定时器（「预算已保存」常驻），
 * 有定时器的页在重复触发同一文案时 state 不变、effect 不重跑，
 * 或旧定时器提前关掉新提示。这里用递增 id 区分每次触发，
 * 定时器只关掉自己那一次，重复触发必然重新计时。
 */
export function useToast(durationMs = 2600): [string | null, (text: string | null) => void] {
  const [entry, setEntry] = useState<{ id: number; text: string } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);

  const setToast = useCallback(
    (text: string | null) => {
      if (timerRef.current != null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (text == null) {
        setEntry(null);
        return;
      }
      seqRef.current += 1;
      const id = seqRef.current;
      setEntry({ id, text });
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setEntry((cur) => (cur && cur.id === id ? null : cur));
      }, durationMs);
    },
    [durationMs],
  );

  useEffect(
    () => () => {
      if (timerRef.current != null) clearTimeout(timerRef.current);
    },
    [],
  );

  return [entry?.text ?? null, setToast];
}
