import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

interface NativeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  imeBottom: number;
  density: number;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * 系统栏 / 键盘统一管理：
 * - Tauri Android 下向 Rust 查询 systemBars / displayCutout / ime insets，写入
 *   --safe-top/right/bottom/left 与 --keyboard-inset（WebView 不支持 env(safe-area-inset-*)）；
 * - visualViewport 高度被压缩（>60px）或原生 IME 高度 >60px 时，html[data-keyboard="open"]；
 * - 纯浏览器 / 单测环境没有原生桥时，退化为「可编辑控件聚焦即视为键盘弹起」；
 * - CSS 据 [data-keyboard="open"] 隐藏底部导航，避免底栏浮在键盘上方。
 */
export function useKeyboardWatcher(): void {
  useEffect(() => {
    const root = document.documentElement;
    let editableFocused = false;
    let nativeIme = 0;
    let nativeAvailable = false;
    // 集成轮：卸载后定时器/异步回调不得再碰 window（单测环境 teardown 后 window 不存在，
    // 曾产生未处理拒绝；真机卸载同理避免写已销毁 root）
    let disposed = false;
    const timers = new Set<number>();
    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id);
        if (!disposed) fn();
      }, ms);
      timers.add(id);
    };

    const refreshNativeInsets = async (): Promise<void> => {
      if (!isTauriRuntime()) return;
      try {
        const insets = await invoke<NativeInsets>("system_insets");
        nativeAvailable = true;
        nativeIme = Math.max(0, insets.imeBottom || 0);
        root.style.setProperty("--safe-top", `${Math.max(0, insets.top || 0)}px`);
        root.style.setProperty("--safe-right", `${Math.max(0, insets.right || 0)}px`);
        root.style.setProperty("--safe-bottom", `${Math.max(0, insets.bottom || 0)}px`);
        root.style.setProperty("--safe-left", `${Math.max(0, insets.left || 0)}px`);
      } catch {
        nativeAvailable = false;
      }
    };

    const update = () => {
      if (disposed || typeof window === "undefined") return;
      const vv = window.visualViewport;
      // 1.0.12：壳高跟随 visualViewport 实测高度，顶栏恒在可视区顶部；
      // WebView 聚焦平移（offsetTop/scrollY）立即归零，内容不进状态栏区
      if (vv) root.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
      if (window.scrollY !== 0 || (vv && vv.offsetTop !== 0)) window.scrollTo(0, 0);
      const viewportKb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      const keyboard = Math.max(viewportKb, nativeIme);
      root.style.setProperty("--keyboard-inset", `${Math.round(keyboard)}px`);
      const browserFallback = editableFocused && !nativeAvailable;
      root.dataset.keyboard = keyboard > 60 || browserFallback ? "open" : "closed";
    };

    // 键盘动画期间 resize/visualViewport 高频触发：探针合并，120ms 内只跑一组
    // （立即+140+420 三段原生查询），尾随补跑一组保证最终 inset 准确，
    // 避免每帧 3 次 invoke 风暴。
    let lastProbeAt = 0;
    let trailingProbe = false;
    const runProbe = () => {
      lastProbeAt = Date.now();
      void refreshNativeInsets().then(update);
      later(() => void refreshNativeInsets().then(update), 140);
      later(() => void refreshNativeInsets().then(update), 420);
    };
    const probe = () => {
      const wait = 120 - (Date.now() - lastProbeAt);
      if (wait <= 0) {
        runProbe();
      } else if (!trailingProbe) {
        trailingProbe = true;
        later(() => {
          trailingProbe = false;
          runProbe();
        }, wait);
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      if (isEditable(event.target)) {
        editableFocused = true;
        update();
        probe();
      }
    };
    const onFocusOut = () => {
      editableFocused = false;
      later(update, 0);
      probe();
    };
    const onResize = () => {
      update();
      probe();
    };
    const onViewport = () => update();

    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    window.visualViewport?.addEventListener("resize", onViewport);
    window.visualViewport?.addEventListener("scroll", onViewport);
    void refreshNativeInsets().then(update);
    update();

    return () => {
      disposed = true;
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      window.visualViewport?.removeEventListener("resize", onViewport);
      window.visualViewport?.removeEventListener("scroll", onViewport);
    };
  }, []);
}