//! 图片压缩管线（M2-4A/审计⑩）：发布选图后前端压缩为「压缩图 + 缩略图」两张 JPEG，
//! 原图不写库不外发。jsdom 无 canvas 时退化为 FileReader 原图（仅测试环境）。
//! 性能口径：object URL 直读文件解码，不再先把整图读成 base64 data URL
//! （旧实现 fallback 与解码各读一遍，大图双倍内存/耗时，且 fallback 恒计算）。

const MAX_EDGE = 1600;
const THUMB_EDGE = 300;
const JPEG_QUALITY = 0.82;

function drawScaled(img: HTMLImageElement, edge: number): HTMLCanvasElement | null {
  const scale = Math.min(1, edge / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext("2d");
  // canvas 不可用时返回 null 由调用方退化，绝不产出空白图冒充压缩结果。
  if (!ctx) return null;
  // JPEG 无透明通道：先铺白底，透明 PNG 不变黑底。
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("解析图片失败"));
    img.src = src;
  });
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
}

export interface CompressedImage {
  /** 压缩图（≤1600px JPEG） */
  full: string;
  /** 缩略图（≤300px JPEG） */
  thumb: string;
}

function compressLoaded(img: HTMLImageElement): CompressedImage | null {
  const full = drawScaled(img, MAX_EDGE);
  const thumb = drawScaled(img, THUMB_EDGE);
  if (!full || !thumb) return null;
  return {
    full: full.toDataURL("image/jpeg", JPEG_QUALITY),
    thumb: thumb.toDataURL("image/jpeg", JPEG_QUALITY),
  };
}

/** 压缩单张图片；canvas 不可用时退化为原图 data URL（不外发原文件）。 */
export async function compressImage(file: File): Promise<CompressedImage> {
  let objectUrl = "";
  try {
    objectUrl = URL.createObjectURL(file);
    const img = await loadImage(objectUrl);
    const out = compressLoaded(img);
    if (out) return out;
  } catch {
    // object URL 不可用（jsdom）或解码失败：落到下方原图退化
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
  const fallback = await readAsDataUrl(file);
  return { full: fallback, thumb: fallback };
}

/** 压缩既有 data URL（角色卡头像导入用）。canvas 不可用时原样返回。 */
export async function compressDataUrl(dataUrl: string): Promise<CompressedImage> {
  if (!dataUrl) return { full: "", thumb: "" };
  try {
    const img = await loadImage(dataUrl);
    return compressLoaded(img) ?? { full: dataUrl, thumb: dataUrl };
  } catch {
    return { full: dataUrl, thumb: dataUrl };
  }
}
