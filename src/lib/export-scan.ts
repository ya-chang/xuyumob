// 导出前文本扫描（单朋友包 / 角色卡 / 全量备份）：后端 export_scan 的
// 前端类型与判定。命中不静默删改：前端预扫后弹确认抽屉，用户确认后带
// scanConfirmed 原样导出；预扫无命中同样带 scanConfirmed=true 直出
// （scanConfirmed 语义 = 「已扫描且用户已知情」，不是权限凭据——能调用
// 导出命令的上下文本就能传 true，后端复扫只兜底没做预扫的旧调用方，
// 重扫一遍全库不增加安全性，只让干净导出慢一倍）。

export interface ExportScanFinding {
  kind: string;
  label: string;
  source: string;
  /** 打码预览（后端已打码，完整命中串不回前端） */
  preview: string;
  /** 同一命中串合并后的出现次数 */
  count: number;
}

export interface ExportScanReport {
  findings: ExportScanFinding[];
  total: number;
  /** 早停标记：true 时 total 只是下限，文案报「至少 N 处」 */
  truncated: boolean;
}

export const EMPTY_EXPORT_SCAN: ExportScanReport = { findings: [], total: 0, truncated: false };

/** 是否需要弹确认抽屉（有命中才弹，无命中直出）。 */
export function exportScanNeedsConfirm(report: ExportScanReport | null | undefined): boolean {
  return !!report && report.total > 0;
}

/** 抽屉标题行文案：报总数；早停时报下限；相同命中已合并计数。 */
export function exportScanSummary(report: ExportScanReport): string {
  const shown = report.findings.length;
  if (report.truncated) {
    return `发现至少 ${report.total} 处疑似密钥或本机路径（已提前停止扫描，相同内容合并后列 ${shown} 类）`;
  }
  return report.total > shown
    ? `发现 ${report.total} 处疑似密钥或本机路径（相同内容合并后 ${shown} 类）`
    : `发现 ${report.total} 处疑似密钥或本机路径`;
}
