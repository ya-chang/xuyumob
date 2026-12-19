//! 图片压缩管线（M2-4A/审计⑩）：发布选图后前端压缩为「压缩图 + 缩略图」两张 JPEG，
//! 原图不写库不外发。jsdom 无 canvas 时退化为 FileReader 原图（仅测试环境）。

const MAX_EDGE = 1600;
const THUMB_EDGE = 300;
const JPEG_QUALITY = 0.82;

function canvasToDataUrl(canvas: HTMLCanvasElement, quality: number): string {
  return canvas.toDataURL("image/jpeg", quality);
}

function drawScaled(img: HTMLImageElement, edge: number): HTMLCanvasElement {
  const scale = Math.min(1, edge / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext("2d");
  if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function loadBitmap(file: File): Promise<HTMLImageElement | null> {
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("解析图片失败"));
      img.src = url;
    });
    return img;
  } catch {
    return null;
  }
}

export interface CompressedImage {
  /** 压缩图（≤1600px JPEG） */
  full: string;
  /** 缩略图（≤300px JPEG） */
  thumb: string;
}

/** 压缩单张图片；canvas 不可用时退化为原图 data URL（不外发原文件）。 */
export async function compressImage(file: File): Promise<CompressedImage> {
  const fallback = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
  const img = await loadBitmap(file);
  if (!img) return { full: fallback, thumb: fallback };
  const full = drawScaled(img, MAX_EDGE);
  const thumb = drawScaled(img, THUMB_EDGE);
  return {
    full: canvasToDataUrl(full, JPEG_QUALITY),
    thumb: canvasToDataUrl(thumb, JPEG_QUALITY),
  };
}

/** 压缩既有 data URL（角色卡头像导入用）。canvas 不可用时原样返回。 */
export async function compressDataUrl(dataUrl: string): Promise<CompressedImage> {
  if (!dataUrl) return { full: "", thumb: "" };
  const img = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("解析图片失败"));
      img.src = dataUrl;
    });
    const full = drawScaled(img, MAX_EDGE);
    const thumb = drawScaled(img, THUMB_EDGE);
    return {
      full: canvasToDataUrl(full, JPEG_QUALITY),
      thumb: canvasToDataUrl(thumb, JPEG_QUALITY),
    };
  } catch {
    return { full: dataUrl, thumb: dataUrl };
  }
}
