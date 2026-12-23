/**
 * 选文件大小预检：读入内存（FileReader/arrayBuffer）之前先看 file.size，
 * 超限直接中文提示取消，不把 GB 级文件读进 WebView 内存再被后端拒绝。
 * 上限与后端同口径：
 * - 桌面包：后端 b64 上限 700MB ≈ 原文件 512MB；
 * - 全量备份/单朋友包（1.0.22 起）：分片上传流式导入，上限 32GB（内存只驻留一片）；
 * - 插件包：后端 MAX_PACKAGE_BYTES 50MB；
 * - 文件附件：后端 data URL 上限 8MB ≈ 原文件 6MB；
 * - 图片附件/角色卡：压缩/解析前原图封顶 32MB（角色卡后端同值）。
 */
export const FILE_LIMITS = {
  backup: 512 * 1024 * 1024,
  // 全量备份/单朋友包走分片上传+流式导入：上限与后端上传封顶同口径（32GB）
  backupStream: 32 * 1024 * 1024 * 1024,
  plugin: 50 * 1024 * 1024,
  attachFile: 6 * 1024 * 1024,
  attachImage: 32 * 1024 * 1024,
  chara: 32 * 1024 * 1024,
} as const;

function fmtMB(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")}MB`;
}

/** 超限返回中文提示文案，未超限返回 null。label 如「备份文件」。 */
export function fileTooLarge(
  file: { size: number },
  maxBytes: number,
  label: string,
): string | null {
  if (!Number.isFinite(file.size) || file.size <= maxBytes) return null;
  return `${label}过大（${fmtMB(file.size)}，上限 ${fmtMB(maxBytes)}），已取消读取`;
}
