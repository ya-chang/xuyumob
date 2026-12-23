import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HoldConfirmButton } from "./HoldConfirm";

describe("HoldConfirmButton 长按门控", () => {
  afterEach(() => vi.useRealTimers());

  it("普通点击不触发，按住满 1.2s 才触发", () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    render(<HoldConfirmButton onConfirm={onConfirm} testId="hold">确认删除</HoldConfirmButton>);
    const btn = screen.getByTestId("hold");
    fireEvent.click(btn);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.pointerDown(btn);
    act(() => vi.advanceTimersByTime(1199));
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("提前松开取消，不触发", () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    render(<HoldConfirmButton onConfirm={onConfirm} testId="hold">清数据</HoldConfirmButton>);
    const btn = screen.getByTestId("hold");
    fireEvent.pointerDown(btn);
    act(() => vi.advanceTimersByTime(600));
    fireEvent.pointerUp(btn);
    act(() => vi.advanceTimersByTime(2000));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("键盘按住 Enter 同样门控；disabled 不触发", () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    const { rerender } = render(
      <HoldConfirmButton onConfirm={onConfirm} testId="hold">确认删除</HoldConfirmButton>,
    );
    const btn = screen.getByTestId("hold");
    fireEvent.keyDown(btn, { key: "Enter" });
    act(() => vi.advanceTimersByTime(1200));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    rerender(
      <HoldConfirmButton onConfirm={onConfirm} testId="hold" disabled>确认删除</HoldConfirmButton>,
    );
    fireEvent.pointerDown(screen.getByTestId("hold"));
    act(() => vi.advanceTimersByTime(2000));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
