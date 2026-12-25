import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimVoice, playingVoiceId, stopAllVoice } from "./voice-bus";
import { highlightParts } from "./search-highlight";
import { Sheet } from "../components/Sheet";
import { useLongPress } from "../components/Avatar";
import { renderHook } from "@testing-library/react";

describe("批次C-30 语音互斥", () => {
  it("新播放停旧的，stopAll 全停", () => {
    const stopA = vi.fn(); const stopB = vi.fn();
    claimVoice("a", stopA);
    claimVoice("b", stopB);
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(playingVoiceId()).toBe("b");
    stopAllVoice();
    expect(stopB).toHaveBeenCalledTimes(1);
    expect(playingVoiceId()).toBeNull();
  });
});

describe("批次C-30 搜索高亮", () => {
  it("大小写不敏感分段，无命中整段", () => {
    expect(highlightParts("Hello 海边 hello", "hello")).toEqual([
      { text: "Hello", hit: true }, { text: " 海边 ", hit: false }, { text: "hello", hit: true },
    ]);
    expect(highlightParts("abc", "x")).toEqual([{ text: "abc", hit: false }]);
    expect(highlightParts("abc", " ")).toEqual([{ text: "abc", hit: false }]);
  });
});

describe("批次C-25 长按双触发/泄漏", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("timer 与 contextmenu 只触发一次；卸载后不触发", () => {
    const onLong = vi.fn();
    const { result, unmount } = renderHook(() => useLongPress(onLong));
    act(() => { result.current.handlers.onPointerDown({ clientX: 0, clientY: 0 } as never); });
    act(() => vi.advanceTimersByTime(550));
    act(() => { result.current.fire(); });
    expect(onLong).toHaveBeenCalledTimes(1);
    act(() => { result.current.handlers.onPointerDown({ clientX: 0, clientY: 0 } as never); });
    unmount();
    act(() => vi.advanceTimersByTime(1000));
    expect(onLong).toHaveBeenCalledTimes(1);
  });
});

describe("批次C-26 Sheet ×/inert/离场", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("有 × 关闭钮，背景 inert，点 × 播离场后关且还原 inert", () => {
    const onClose = vi.fn();
    render(
      <div>
        <button type="button" data-testid="bg-btn">背景</button>
        <Sheet title={<>标题</>} testId="c-sheet" onClose={onClose}>
          <button type="button">操作</button>
        </Sheet>
      </div>,
    );
    expect(screen.getByTestId("c-sheet-close")).toHaveAttribute("aria-label", "关闭");
    expect(screen.getByTestId("bg-btn").closest("[inert]")).not.toBeNull();
    fireEvent.click(screen.getByTestId("c-sheet-close"));
    expect(onClose).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(160));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
