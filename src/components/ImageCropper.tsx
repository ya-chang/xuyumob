/**
 * 图片裁剪（素材路）：选图后前端本地裁剪，canvas 输出 data URL，原图不外发。
 * 两种比例：方形头像（1:1）/ 宽幅背景（16:9）。拖动平移、双指捏合或滑杆缩放、
 * 滚轮缩放；Apple HIG 手势口径（直接操纵 + 明确的取消/确认），M3 8dp 间距与
 * 触控目标 ≥44px，design-taste 克制单色（蓝灰 #476b9c 仅确认键）。
 * jsdom / canvas 不可用时退化为原图 data URL（与 lib/image 同口径，不假装裁过：
 * 调用方拿到的是原图，真实设备走 canvas 真裁剪）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactElement } from "react";
import { Sheet } from "./Sheet";
import { Icon } from "./Icon";

export type CropAspect = "square" | "wide";

export interface ImageCropperProps {
  /** 待裁剪图片文件（本地选择） */
  file: File;
  /** square=头像 1:1；wide=背景/封面 16:9 */
  aspect: CropAspect;
  title: string;
  onCancel: () => void;
  /** 输出 JPEG data URL（方形 512×512，宽幅 1280×720） */
  onConfirm: (dataUrl: string) => void;
}

const OUTPUT: Record<CropAspect, { w: number; h: number; ratio: number }> = {
  square: { w: 512, h: 512, ratio: 1 },
  wide: { w: 1280, h: 720, ratio: 16 / 9 },
};
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;

interface Transform {
  zoom: number;
  /** 图片左上角相对裁剪框左上角的偏移（px，≤0） */
  x: number;
  y: number;
}

export function ImageCropper({ file, aspect, title, onCancel, onConfirm }: ImageCropperProps): ReactElement {
  const out = OUTPUT[aspect];
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [srcUrl, setSrcUrl] = useState<string>("");
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [stage, setStage] = useState<{ w: number; h: number }>({ w: 320, h: 320 / out.ratio });
  const [tf, setTf] = useState<Transform>({ zoom: 1, x: 0, y: 0 });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinchDist = useRef<number | null>(null);

  // 文件 → object URL（本地，不外发）；卸载释放
  useEffect(() => {
    let url = "";
    try {
      url = URL.createObjectURL(file);
      setSrcUrl(url);
    } catch {
      // jsdom 等无 createObjectURL：退化 FileReader
      const reader = new FileReader();
      reader.onload = () => setSrcUrl(String(reader.result ?? ""));
      reader.onerror = () => setError("图片读取失败，请换一张");
      reader.readAsDataURL(file);
    }
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);

  // 裁剪框尺寸随容器（ResizeObserver 缺失时用初值）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth || 320;
      setStage((cur) => (cur.w === w ? cur : { w, h: w / out.ratio }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [out.ratio]);

  /** cover 基准缩放：zoom=1 时图片恰好铺满裁剪框 */
  const baseScale = natural ? Math.max(stage.w / natural.w, stage.h / natural.h) : 1;

  const clamp = useCallback(
    (t: Transform): Transform => {
      if (!natural) return t;
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, t.zoom));
      const scale = baseScale * zoom;
      const dw = natural.w * scale;
      const dh = natural.h * scale;
      return {
        zoom,
        x: Math.min(0, Math.max(stage.w - dw, t.x)),
        y: Math.min(0, Math.max(stage.h - dh, t.y)),
      };
    },
    [natural, baseScale, stage.w, stage.h],
  );

  const center = useCallback(
    (zoom: number): Transform => {
      if (!natural) return { zoom, x: 0, y: 0 };
      const scale = baseScale * zoom;
      return clamp({
        zoom,
        x: (stage.w - natural.w * scale) / 2,
        y: (stage.h - natural.h * scale) / 2,
      });
    },
    [natural, baseScale, stage.w, stage.h, clamp],
  );

  // 图片就绪 / 框尺寸变化后居中（仅首次与尺寸变化，不打断用户拖动中的缩放）
  const centeredFor = useRef<string>("");
  useEffect(() => {
    if (!natural) return;
    const key = `${natural.w}x${natural.h}@${Math.round(stage.w)}`;
    if (centeredFor.current === key) return;
    centeredFor.current = key;
    setTf(center(1));
  }, [natural, stage.w, center]);

  const setZoom = (zoom: number) => {
    // 以裁剪框中心为锚缩放，避免画面跳走
    setTf((prev) => {
      if (!natural) return { ...prev, zoom };
      const oldScale = baseScale * prev.zoom;
      const next = clamp({ zoom, x: prev.x, y: prev.y });
      const newScale = baseScale * next.zoom;
      const cx = (stage.w / 2 - prev.x) / oldScale;
      const cy = (stage.h / 2 - prev.y) / oldScale;
      return clamp({ zoom: next.zoom, x: stage.w / 2 - cx * newScale, y: stage.h / 2 - cy * newScale });
    });
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchDist.current = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchDist.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > 0) setZoom(tf.zoom * (dist / pinchDist.current));
      pinchDist.current = dist;
      return;
    }
    if (pointers.current.size === 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      setTf((t) => clamp({ ...t, x: t.x + dx, y: t.y + dy }));
    }
  };
  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchDist.current = null;
  };

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    if (error) {
      // 图片已解析失败：不许静默退化原图冒充裁剪结果
      setBusy(false);
      return;
    }
    try {
      const img = imgRef.current;
      if (!img || !natural) throw new Error("图片还没加载好");
      const canvas = document.createElement("canvas");
      canvas.width = out.w;
      canvas.height = out.h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas-unavailable");
      const scale = baseScale * tf.zoom;
      ctx.drawImage(
        img,
        -tf.x / scale,
        -tf.y / scale,
        stage.w / scale,
        stage.h / scale,
        0,
        0,
        out.w,
        out.h,
      );
      onConfirm(canvas.toDataURL("image/jpeg", 0.88));
    } catch {
      // 真机已解码出图却裁剪失败：报错重试，绝不拿未裁原图冒充裁剪结果
      // （原图可达数 MB，进库/进备份都破轻量化）。仅图片未解码的测试环境
      // 才退化原图，且限小文件。
      if (natural || file.size > 2 * 1024 * 1024) {
        setError("图片处理失败，请换一张");
        return;
      }
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.onerror = () => reject(new Error("read-failed"));
          reader.readAsDataURL(file);
        });
        if (dataUrl) onConfirm(dataUrl);
        else setError("图片处理失败，请换一张");
      } catch {
        setError("图片处理失败，请换一张");
      }
    } finally {
      setBusy(false);
    }
  };

  const scale = baseScale * tf.zoom;

  return (
    <Sheet title={title} onClose={onCancel} testId="image-cropper" tall closeOnMask={false} closeDisabled={busy}>
      <div className="cropper">
        <p className="cropper__hint">拖动调整位置，双指或滑杆缩放。本地处理，原图不外发。</p>
        <div
          ref={stageRef}
          className={`cropper__stage cropper__stage--${aspect}`}
          data-testid="cropper-stage"
          role="application"
          tabIndex={0}
          aria-label="裁剪区域，可拖动或用方向键调整位置，加减号缩放"
          style={{ aspectRatio: String(out.ratio) }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onWheel={(e) => setZoom(tf.zoom * (e.deltaY < 0 ? 1.08 : 0.92))}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 24 : 8;
            if (e.key === "ArrowLeft") setTf((t) => clamp({ ...t, x: t.x + step }));
            else if (e.key === "ArrowRight") setTf((t) => clamp({ ...t, x: t.x - step }));
            else if (e.key === "ArrowUp") setTf((t) => clamp({ ...t, y: t.y + step }));
            else if (e.key === "ArrowDown") setTf((t) => clamp({ ...t, y: t.y - step }));
            else if (e.key === "+" || e.key === "=") setZoom(tf.zoom * 1.1);
            else if (e.key === "-" || e.key === "_") setZoom(tf.zoom / 1.1);
            else return;
            e.preventDefault();
          }}
        >
          {srcUrl ? (
            <img
              ref={imgRef}
              src={srcUrl}
              alt=""
              draggable={false}
              className="cropper__img"
              style={
                natural
                  ? {
                      width: natural.w * scale,
                      height: natural.h * scale,
                      transform: `translate(${tf.x}px, ${tf.y}px)`,
                    }
                  : undefined
              }
              onLoad={(e) => {
                const el = e.currentTarget;
                setNatural({ w: el.naturalWidth || el.width, h: el.naturalHeight || el.height });
              }}
              onError={() => setError("图片解析失败，请换一张")}
            />
          ) : null}
          <div className="cropper__frame" aria-hidden="true" />
        </div>
        {error ? (
          <p className="form-error" role="alert" data-testid="cropper-error">
            {error}
          </p>
        ) : null}
        <div className="cropper__zoom">
          <Icon name="zoom-in" size={18} />
          <span>缩放</span>
          <input
            type="range"
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step={0.01}
            value={tf.zoom}
            aria-label="缩放"
            data-testid="cropper-zoom"
            onChange={(e) => setZoom(Number(e.target.value))}
          />
          <button
            type="button"
            className="ghost-button cropper__reset"
            data-testid="cropper-reset"
            onClick={() => setTf(center(1))}
          >
            <Icon name="rotate-ccw" size={16} />
            重置
          </button>
        </div>
        <div className="cropper__actions">
          <button type="button" className="ghost-button" data-testid="cropper-cancel" disabled={busy} onClick={onCancel}>
            <Icon name="x" size={18} />
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            data-testid="cropper-confirm"
            disabled={busy}
            onClick={() => void confirm()}
          >
            <Icon name="crop" size={18} />
            {busy ? "处理中…" : "使用此图"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
