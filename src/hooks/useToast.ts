import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 全站统一 Toast（批次C-26 队列化）：多条依次显示不互相顶掉，上限 3 条，
 * 同文案重复触发只重置当前计时不重复入队；手动 null 清空队列。
 * 渲染侧 .toast 已 pointer-events:none（不挡点击）且 z-index 低于 Sheet 遮罩（不压抽屉）。
 */
export function useToast(durationMs = 2600): [string | null, (text: string | null) => void] {
  const [queue, setQueue] = useState<{ id: number; text: string }[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const currentIdRef = useRef<number | null>(null);

  const armTimer = useCallback((id: number) => {
    if (timerRef.current != null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setQueue((q) => q.filter((e) => e.id !== id));
    }, durationMs);
  }, [durationMs]);

  const setToast = useCallback((text: string | null) => {
    if (text == null) {
      if (timerRef.current != null) clearTimeout(timerRef.current);
      timerRef.current = null;
      setQueue([]);
      return;
    }
    setQueue((q) => {
      if (q[0]?.text === text) { armTimer(q[0].id); return q; }
      if (q.some((e) => e.text === text)) return q;
      seqRef.current += 1;
      // 有等待条时当前条快速推进（最多再停 800ms），结果类提示不被旧提示压太久
      if (q.length > 0) {
        if (timerRef.current != null) clearTimeout(timerRef.current);
        const curId = q[0].id;
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setQueue((qq) => qq.filter((e) => e.id !== curId));
        }, 800);
      }
      return [...q, { id: seqRef.current, text }].slice(-3);
    });
  }, [armTimer]);

  const current = queue[0] ?? null;
  useEffect(() => {
    if (current && currentIdRef.current !== current.id) {
      currentIdRef.current = current.id;
      armTimer(current.id);
    }
    if (!current) currentIdRef.current = null;
  }, [current, armTimer]);

  useEffect(() => () => { if (timerRef.current != null) clearTimeout(timerRef.current); }, []);
  return [current?.text ?? null, setToast];
}
