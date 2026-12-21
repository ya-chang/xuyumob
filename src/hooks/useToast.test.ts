import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToast } from "./useToast";

describe("useToast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("自动消失（预算已保存不常驻）", () => {
    const { result } = renderHook(() => useToast());
    act(() => result.current[1]("预算已保存"));
    expect(result.current[0]).toBe("预算已保存");
    act(() => vi.advanceTimersByTime(2599));
    expect(result.current[0]).toBe("预算已保存");
    act(() => vi.advanceTimersByTime(1));
    expect(result.current[0]).toBeNull();
  });

  it("重复触发同一文案重置定时器，不被旧定时器提前关掉", () => {
    const { result } = renderHook(() => useToast(2600));
    act(() => result.current[1]("已保存"));
    act(() => vi.advanceTimersByTime(2000));
    act(() => result.current[1]("已保存"));
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current[0]).toBe("已保存");
    act(() => vi.advanceTimersByTime(600));
    expect(result.current[0]).toBeNull();
  });

  it("新文案替换旧文案并重新计时；手动 null 立即关闭", () => {
    const { result } = renderHook(() => useToast(2200));
    act(() => result.current[1]("第一条"));
    act(() => vi.advanceTimersByTime(2000));
    act(() => result.current[1]("第二条"));
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current[0]).toBe("第二条");
    act(() => result.current[1](null));
    expect(result.current[0]).toBeNull();
  });
});
