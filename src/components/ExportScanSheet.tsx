// 导出前扫描命中确认抽屉：列出疑似密钥/本机路径（打码预览 + 出处 +
// 合并次数），明示不会自动删改——取消则不导出，确认则原样导出。
// 单朋友包 / 角色卡 / 全量备份共用。
import { Sheet } from "./Sheet";
import { exportScanSummary, type ExportScanReport } from "../lib/export-scan";

export function ExportScanSheet(props: {
  report: ExportScanReport;
  /** 正在导出（含确认后重试）：抽屉不可关、按钮禁用 */
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { report, busy = false, onCancel, onConfirm } = props;
  return (
    <Sheet
      onClose={onCancel}
      testId="export-scan-sheet"
      tall
      closeOnMask={false}
      closeDisabled={busy}
      title={<>导出前检查</>}
    >
      <p className="hint-line" data-testid="export-scan-summary">
        {exportScanSummary(report)}。这些内容在人设 / 聊天 / 记忆 / 世界书等文本里，
        导出文件会原样带上，分享出去就可能泄漏。
      </p>
      <p className="hint-line">
        絮语不会自动删改这些内容。建议先取消，去原文里删掉再导出；
        如果确认是剧情或示例、不是真密钥，可以仍要原样导出。
      </p>
      <div data-testid="export-scan-findings">
        {report.findings.map((f, i) => (
          <div className="memory-kv" key={`${f.source}-${f.preview}-${i}`}>
            <span>
              {f.label}
              {f.count > 1 ? ` ×${f.count}` : ""}
              <small className="menu-item__hint">{f.source}</small>
            </span>
            <b>{f.preview}</b>
          </div>
        ))}
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="ghost-button pressable"
          data-testid="export-scan-cancel"
          disabled={busy}
          onClick={onCancel}
        >
          取消，先去删掉
        </button>
        <button
          type="button"
          className="danger-button pressable"
          data-danger="true"
          data-testid="export-scan-confirm"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "导出中…" : "仍要原样导出"}
        </button>
      </div>
    </Sheet>
  );
}
