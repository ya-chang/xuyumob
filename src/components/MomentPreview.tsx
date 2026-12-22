/** 动态图片全屏预览（审计修复 B 组自 MomentPages 抽出，Tab 信息流与动态
 * 二级页共用；系统返回/Esc/点背景关闭，返回拦截与 Sheet 同口径）。 */
import { useEffect, useRef, type ReactElement } from "react";
import { Icon } from "./Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import { registerBackInterceptor } from "../lib/router";

/** 图片全屏预览（定版 viewer）：黑底全屏，顶栏计数+关闭，底栏上一张/圆点/下一张，
 *  保存/复制；触摸左右滑、方向键翻页、Esc/点背景关闭。删单图后端无接口，不设假按钮。 */
export function MomentPreview({
  images,
  index,
  onIndex,
  onClose,
  onToast,
}: {
  images: string[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}): ReactElement {
  const touchX = useRef<number | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    closeRef.current?.focus();
    return registerBackInterceptor(() => {
      onCloseRef.current();
      return true;
    });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") onIndex(Math.max(0, index - 1));
      if (e.key === "ArrowRight") onIndex(Math.min(images.length - 1, index + 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, images.length, onClose, onIndex]);

  const save = () => {
    const a = document.createElement("a");
    a.href = images[index];
    a.download = `xuyu-moment-${index + 1}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    onToast("已保存图片");
  };
  const copy = () => {
    const src = images[index];
    const write = (blob: Blob) =>
      navigator.clipboard
        .write([new ClipboardItem({ [blob.type || "image/png"]: blob })])
        .then(() => onToast("已复制图片"), () => onToast("复制没成功，再试一次"));
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      onToast("这台设备不支持复制图片");
      return;
    }
    void fetch(src).then((r) => r.blob()).then(write).catch(() => onToast("复制没成功，再试一次"));
  };

  return (
    <div
      className="moment-preview"
      data-testid="moment-preview"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      onClick={onClose}
      onTouchStart={(e) => {
        touchX.current = e.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        const start = touchX.current;
        touchX.current = null;
        if (start == null) return;
        const delta = (e.changedTouches[0]?.clientX ?? 0) - start;
        if (Math.abs(delta) < 40) return;
        if (delta > 0) onIndex(Math.max(0, index - 1));
        else onIndex(Math.min(images.length - 1, index + 1));
      }}
    >
      <div className="moment-preview__top" onClick={(e) => e.stopPropagation()}>
        <span className="moment-preview__counter" data-testid="moment-preview-counter">
          {index + 1} / {images.length}
        </span>
        <button ref={closeRef} type="button" aria-label="关闭预览" data-testid="moment-preview-close" onClick={onClose}>
          <Icon name="x" size={20} />
        </button>
      </div>
      <img src={images[index]} alt="" onError={hideBrokenImg} onClick={(e) => e.stopPropagation()} />
      <div className="moment-preview__nav" onClick={(e) => e.stopPropagation()}>
        <button type="button" aria-label="上一张" data-testid="moment-preview-prev"
          disabled={index <= 0} onClick={() => onIndex(Math.max(0, index - 1))}>
          ‹ 上一张
        </button>
        <span className="moment-preview__dots" aria-hidden="true">
          {images.map((_, i) => (
            <i key={`preview-dot-${i}`} style={{
              display: "inline-block", width: 7, height: 7, borderRadius: "50%", marginRight: 6,
              background: i === index ? "#fff" : "rgba(255,255,255,.35)",
            }} />
          ))}
        </span>
        <button type="button" aria-label="下一张" data-testid="moment-preview-next"
          disabled={index >= images.length - 1} onClick={() => onIndex(Math.min(images.length - 1, index + 1))}>
          下一张 ›
        </button>
      </div>
      <div className="moment-preview__nav" onClick={(e) => e.stopPropagation()}>
        <button type="button" data-testid="moment-preview-save" onClick={save}>保存</button>
        <button type="button" data-testid="moment-preview-copy" onClick={copy}>复制</button>
      </div>
    </div>
  );
}

