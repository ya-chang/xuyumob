import { describe, expect, it } from "vitest";
import { EMPTY_EXPORT_SCAN, exportScanNeedsConfirm, exportScanSummary } from "./export-scan";

describe("导出前扫描判定", () => {
  it("无命中直出：不弹确认抽屉", () => {
    expect(exportScanNeedsConfirm(EMPTY_EXPORT_SCAN)).toBe(false);
    expect(exportScanNeedsConfirm(null)).toBe(false);
    expect(exportScanNeedsConfirm(undefined)).toBe(false);
  });

  it("有命中弹确认抽屉，摘要报总数与合并类数", () => {
    const report = {
      total: 63,
      truncated: false,
      findings: [
        { kind: "api_key", label: "疑似 API Key（sk-）", source: "聊天记录 · content", preview: "sk-p…yz", count: 63 },
      ],
    };
    expect(exportScanNeedsConfirm(report)).toBe(true);
    expect(exportScanSummary(report)).toContain("63 处");
    expect(exportScanSummary(report)).toContain("合并后 1 类");
    expect(exportScanSummary({ total: 1, truncated: false, findings: report.findings })).not.toContain("合并");
  });

  it("早停时摘要报下限", () => {
    const report = {
      total: 200,
      truncated: true,
      findings: [
        { kind: "local_path", label: "本机文件路径", source: "聊天记录 · content", preview: "/hom…xt", count: 200 },
      ],
    };
    expect(exportScanSummary(report)).toContain("至少 200 处");
  });
});
