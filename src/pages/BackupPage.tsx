import { HoldConfirmButton } from "../components/HoldConfirm";
import { ExportScanSheet } from "../components/ExportScanSheet";
import { exportScanNeedsConfirm, type ExportScanReport } from "../lib/export-scan";
import { Sheet } from "../components/Sheet";
import { SegmentedThumb } from "../components/SegmentedThumb";
import { useToast } from "../hooks/useToast";
// P13 数据备份（M4，O1B O2A O3A O4B O5A O6A O7B）：
// 数据概览卡 / 分项勾选导出（默认全勾）/ 导入先预览 → 冲突合并·覆盖 / 校验失败不动数据 /
// 导入前自动快照可回滚 / 自动备份保留份数（本地不上传）/ 桌面互通说明与真实能力一致。
// 硬规则：API Key 永不进备份（O4B，恢复后重填）；备份恢复零 Token；O7B 不做存储清理区。
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import {
  api,
  backupApi,
  desktopApi,
  type BackupExportResult,
  type BackupImportReport,
  type BackupPreviewView,
  type BackupStats,
  type SnapshotItem,
} from "../lib/api";
import { m9Api, onBackupImportProgress, onBackupProgress, uploadBackupFile, type BackupProgressView, type FriendPackPreviewView } from "../lib/api";
import { goBack, type TabKey } from "../lib/router";
import { FILE_LIMITS, fileTooLarge } from "../lib/file-limit";

function fmtBytes(n: number): string {
  // UI 重做轮 M6U-B：NaN/负数防御（旧版 NaN 直接渲染成「NaN MB」）
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTimeMs(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "从未";
  return new Date(ms).toLocaleString();
}

export function BackupPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [stats, setStats] = useState<BackupStats | null>(null);
  const [sections, setSections] = useState({
    friends: true,
    messages: true,
    momentsImages: true,
    plugins: true,
  });
  const [exported, setExported] = useState<BackupExportResult | null>(null);
  // 导出前扫描命中待确认（不静默删改）：确认后带 scanConfirmed 原样导出
  const [scanPending, setScanPending] = useState<ExportScanReport | null>(null);
  const [toast, setToast] = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  // 1.0.21 流式导出进度（backup://export-progress）
  const [exportProgress, setExportProgress] = useState<BackupProgressView | null>(null);
  const [preview, setPreview] = useState<{ b64?: string; uploadId?: string; view: BackupPreviewView; fileName: string; desktop?: boolean } | null>(null);
  // 流式导入：上传进度（字节）与导入进度事件
  const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number } | null>(null);
  const [importProgress, setImportProgress] = useState<BackupProgressView | null>(null);
  // M9⑩：备份加密（AES-256-GCM + 密码派生；忘记密码无法恢复）
  const [encrypt, setEncrypt] = useState(false);
  const [encPw, setEncPw] = useState("");
  const [encPw2, setEncPw2] = useState("");
  // 导入侧密码（加密备份 / 加密 .xuyu 单朋友包共用）
  const [importPw, setImportPw] = useState("");
  // M9⑩：单朋友 .xuyu 包导入预览
  const [packPreview, setPackPreview] = useState<{ uploadId: string; view: FriendPackPreviewView; fileName: string } | null>(null);
  const [packBusy, setPackBusy] = useState(false);
  const packRef = useRef<HTMLInputElement | null>(null);
  const [conflict, setConflict] = useState(false);
  const [report, setReport] = useState<BackupImportReport | null>(null);
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [autoOnExit, setAutoOnExit] = useState(false);
  const [snapBusy, setSnapBusy] = useState(false);
  const [snapshots, setSnapshots] = useState<SnapshotItem[]>([]);
  const [dbRecovery, setDbRecovery] = useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<SnapshotItem | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  // UI 重做轮 M6U-B：一屏分段（导出/导入/自动/互通）
  const [seg, setSeg] = useState<"export" | "import" | "auto" | "interop">("export");
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = () => {
    backupApi.stats().then(setStats).catch(() => setStats(null));
    backupApi.snapshotList().then(setSnapshots).catch(() => setSnapshots([]));
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    void onBackupProgress((p) => { if (alive) setExportProgress(p.phase === "done" ? null : p); })
      .then((un) => { if (alive) unlisten = un; else un(); })
      .catch(() => undefined);
    let unlistenImport: (() => void) | null = null;
    void onBackupImportProgress((p) => { if (alive) setImportProgress(p.phase === "done" ? null : p); })
      .then((un) => { if (alive) unlistenImport = un; else un(); })
      .catch(() => undefined);
    return () => { alive = false; unlisten?.(); unlistenImport?.(); };
  }, []);

  useEffect(() => {
    refresh();
    // M5 修复轮 P1-24：坏库自愈后在此明示（旧：启动即死无任何提示）
    Promise.resolve()
      .then(() => api.dbStatus())
      .then((s) => setDbRecovery(s.recovery))
      .catch(() => undefined);
    void (async () => {
      const g = async (k: string, d: string) => (await api.settingGet(k).catch(() => null)) ?? d;
      setAutoEnabled((await g("backup.auto_enabled", "0")) === "1");
      // 1.0.16：份数/频率固定 3 份/7 天，不再落库设置。
      setAutoOnExit((await g("backup.auto_on_exit", "0")) === "1");
    })();
  }, []);

  const setAuto = (key: string, value: string) => {
    const prev = { autoEnabled };
    void api.settingSet(key, value).catch(() => {
      setAutoEnabled(prev.autoEnabled);
      setToast("自动备份设置保存失败，已还原");
    });
    if (key === "backup.auto_enabled") setAutoEnabled(value === "1");
    const willEnable = key === "backup.auto_enabled" ? value === "1" : autoEnabled;
    if (willEnable) {
      // 设置即触发一次时机判定（本地，不上传）
      void backupApi
        .autoRun(3, 7)
        .then((p) => {
          if (p) {
            setToast("已自动备份一份（本地保留）");
            refresh();
          }
        })
        .catch(() => undefined);
    }
  };

  const doExport = async (scanConfirmed = false) => {
    // M9⑩：加密导出前置校验（密码长度、两次一致）
    if (encrypt) {
      if (encPw.length < 6) { setToast("加密密码至少 6 位"); return; }
      if (encPw !== encPw2) { setToast("两次输入的密码不一致"); return; }
    }
    setBusy("export");
    setExported(null);
    setExportProgress(null);
    try {
      const sectionsInput = {
        friends: sections.friends,
        messages: sections.messages,
        momentsImages: sections.momentsImages,
        plugins: sections.plugins,
      };
      // 导出前扫描：无命中直出；有命中弹确认抽屉，不静默删改原文。
      // 预扫干净与确认命中都传 scanConfirmed=true 消双扫（后端只兜底未预扫调用方）。
      if (!scanConfirmed) {
        const report = await backupApi.backupScan(sectionsInput);
        if (exportScanNeedsConfirm(report)) {
          setScanPending(report);
          return;
        }
      }
      const res = await backupApi.exportZip(sectionsInput, encrypt ? encPw : null, true);
      setExported(res);
      setToast(encrypt ? "已加密导出（忘记密码无法恢复，务必记牢）" : "备份已导出（不含 API Key）");
      refresh();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
      setExportProgress(null);
    }
  };

  const shareExport = async () => {
    if (!exported || busy === "share") return;
    if (!exported.b64) {
      // 大包流式落盘、b64 为空：不分享空文件，只报已存路径
      setToast(`备份包较大，已保存：${exported.savedPath}`);
      return;
    }
    setBusy("share");
    try {
      const bin = Uint8Array.from(atob(exported.b64), (c) => c.charCodeAt(0));
      const file = new File([bin], exported.fileName, { type: "application/zip" });
      const nav = navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean;
        share?: (d: { files: File[]; title?: string }) => Promise<void>;
      };
      if (nav.canShare?.({ files: [file] }) && nav.share) {
        await nav.share({ files: [file], title: "絮语数据备份" });
      } else {
        setToast(`当前系统不支持应用内分享；备份已存：${exported.savedPath}`);
      }
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
    }
  };

  const onPickFile = async (file: File) => {
    // 流式导入：分片上传 + 文件版预览，>1GB 包不全量进内存
    const tooLarge = fileTooLarge(file, FILE_LIMITS.backupStream, "备份文件");
    if (tooLarge) { setToast(tooLarge); return; }
    setBusy("preview");
    // 换文件时放弃上一份未导入的上传，防 .part 残留堆积
    if (preview?.uploadId) void backupApi.abortUpload(preview.uploadId).catch(() => undefined);
    let uploadId: string | null = null;
    try {
      uploadId = await uploadBackupFile(file, (sent, total) => setUploadProgress({ sent, total }));
      const view = await backupApi.previewUpload(uploadId, importPw || null);
      setPreview({ uploadId, view, fileName: file.name });
    } catch (e) {
      if (uploadId) void backupApi.abortUpload(uploadId).catch(() => undefined);
      setToast(`备份校验未通过，现有数据未改动：${String(e)}`);
    } finally {
      setBusy(null);
      setUploadProgress(null);
    }
  };

  // T3A 桌面互通：读桌面数据包（zip）→ 转换层 → 预览 → 合并/覆盖导入（复用快照机制）
  const onPickDesktopFile = async (file: File) => {
    const tooLarge = fileTooLarge(file, FILE_LIMITS.backup, "桌面数据包");
    if (tooLarge) { setToast(tooLarge); return; }
    setBusy("desktop");
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("读取文件失败"));
        reader.readAsDataURL(file);
      });
      const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const view = await desktopApi.preview(b64);
      setPreview({ b64, view, fileName: file.name, desktop: true });
      setToast("已解析桌面数据包，导入前请核对预览（Key 不导入）");
    } catch (e) {
      setToast(`桌面数据包解析失败，现有数据未改动：${String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const doDesktopExport = async () => {
    setBusy("desktopExport");
    try {
      const res = await desktopApi.exportZip();
      setExported(res);
      setToast("已导出桌面版格式（models.yaml 不含 Key）");
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
    }
  };

  // M9⑩：单朋友 .xuyu 包导入（预览 → 合并/覆盖恢复；与全量备份分开入口）
  // 1.0.22：改走分片上传 + 文件版流式预览/导入（与全量备份同通道），
  // >512MB 包不再整文件 readAsDataURL 进 WebView 内存。
  const onPickPack = async (file: File) => {
    const tooLarge = fileTooLarge(file, FILE_LIMITS.backupStream, "单朋友数据包");
    if (tooLarge) { setToast(tooLarge); return; }
    setPackBusy(true);
    // 换文件时放弃上一份未导入的上传，防 .part 残留堆积
    if (packPreview?.uploadId) void backupApi.abortUpload(packPreview.uploadId).catch(() => undefined);
    setPackPreview(null);
    let uploadId: string | null = null;
    try {
      uploadId = await uploadBackupFile(file, (sent, total) => setUploadProgress({ sent, total }));
      const view = await m9Api.friendPackPreviewUpload(uploadId, importPw || null);
      setPackPreview({ uploadId, view, fileName: file.name });
    } catch (e) {
      if (uploadId) void backupApi.abortUpload(uploadId).catch(() => undefined);
      setToast(`数据包校验未通过，现有数据未改动：${String(e)}`);
    } finally {
      setPackBusy(false);
      setUploadProgress(null);
    }
  };

  // 取消单朋友包预览：放弃分片上传，清理后端 .part
  const closePackPreview = () => {
    if (packPreview?.uploadId) void backupApi.abortUpload(packPreview.uploadId).catch(() => undefined);
    setPackPreview(null);
  };

  const doPackImport = async (mode: "merge" | "overwrite") => {
    if (!packPreview || packBusy) return;
    setPackBusy(true);
    try {
      // 成功后端删 .part；失败保留上传，可改密码/模式重试（取消才 abort）
      const rep = await m9Api.friendPackImportUpload(packPreview.uploadId, importPw || null, mode);
      setReport(rep);
      setPackPreview(null);
      setToast(mode === "merge" ? "已合并恢复这位朋友" : "已覆盖恢复这位朋友");
      refresh();
    } catch (e) {
      setToast(`恢复失败，现有数据未改动：${String(e)}`);
    } finally {
      setPackBusy(false);
      setImportProgress(null);
    }
  };

  const doImport = async (mode: "merge" | "overwrite") => {
    if (!preview || busy === "import") return;
    setBusy("import");
    try {
      const rep = preview.desktop
        ? await desktopApi.importZip(preview.b64 ?? "", mode)
        : preview.uploadId
          ? await backupApi.importUpload(preview.uploadId, mode, importPw || null)
          : await backupApi.importZip(preview.b64 ?? "", mode, importPw || null);
      setReport(rep);
      setPreview(null);
      setConflict(false);
      setToast(`导入完成（${mode === "merge" ? "合并" : "覆盖"}）`);
      refresh();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
      setImportProgress(null);
    }
  };

  return (
    <section className="secondary-page page-push" data-testid="secondary-P13" data-page-id="P13">
      <PageHeader title="数据备份" onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P13" />
      <div className="page-scroll" data-testid="secondary-scroll-P13">
        {/* 数据概览卡 */}
        <div className="notice-card" data-testid="p13-overview">
          <Icon name="database" size={16} />
          <span>
            朋友 {stats?.friendCount ?? "…"} · 消息 {stats?.messageCount ?? "…"} · 动态 {stats?.momentCount ?? "…"}
            {" · "}总占用 {stats ? fmtBytes(stats.totalBytes) : "…"}
            {" · "}上次备份：{stats ? fmtTimeMs(stats.lastBackupAt) : "…"}
          </span>
        </div>
        {dbRecovery && (
          <div className="notice-card" data-testid="p13-db-recovery-warn" role="alert">
            <Icon name="warning" size={16} />
            <span>{dbRecovery}</span>
          </div>
        )}

        {/* UI 重做轮 M6U-B：一屏分段（导出/导入/自动/互通），快照与回滚归导入段 */}
        <div className="segmented" data-testid="p13-tabs">
<SegmentedThumb />
          {(
            [
              ["export", "导出"],
              ["import", "导入"],
              ["auto", "快照"],
              ["interop", "桌面互通"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              className={`segmented__item ${seg === v ? "is-active" : ""}`}
              data-testid={`p13-tab-${v}`}
              aria-pressed={seg === v}
              onClick={() => setSeg(v)}
            >
              {label}
            </button>
          ))}
        </div>

        {seg === "export" ? (
          <>
            {/* 导出备份（O1B 分项勾选，默认全勾） */}
            <div className="detail-actions detail-actions--switches" data-testid="p13-export-sections">
              {(
                [
                  ["friends", "朋友人设（朋友资料、人设、世界书）"],
                  ["messages", "聊天记忆（会话、消息、长期记忆、摘要）"],
                  ["momentsImages", "动态图片（仅配图文件；动态文字始终随备份恢复）"],
                  ["plugins", "插件设置（已装插件与配置）"],
                ] as const
              ).map(([key, label]) => (
                <label className="switch-row" key={key} data-testid={`p13-section-${key}`}>
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    checked={sections[key]}
                    onChange={(e) => setSections((s) => ({ ...s, [key]: e.target.checked }))}
                  />
                </label>
              ))}
            </div>
            <div className="card" data-testid="p13-export-manifest">
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">朋友与人设</span><span className="provider-row__meta">{stats ? `${stats.friendCount} 位朋友 · 含世界书` : "…"}</span></span></div>
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">聊天记录</span><span className="provider-row__meta">{stats ? `${stats.messageCount} 条` : "…"}</span></span></div>
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">记忆</span><span className="provider-row__meta">锚点与活跃上下文（随聊天记忆导出）</span></span></div>
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">动态与图片</span><span className="provider-row__meta">{stats ? `${stats.momentCount} 条动态` : "…"}</span></span></div>
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">设置与主题</span><span className="provider-row__meta">随备份导出（不含密钥）</span></span></div>
              <div className="provider-row" data-testid="p13-export-estimate"><span className="provider-row__text">
                <span className="provider-row__name">预计备份包大小</span>
                <span className="provider-row__meta">{stats ? `约 ${fmtBytes(Math.round(stats.totalBytes * (Object.values(sections).filter(Boolean).length / 4)))}（按本机总占用与勾选分项估算，实际以导出文件为准）` : "…"}</span>
              </span></div>
              <div className="provider-row"><span className="provider-row__text"><span className="provider-row__name">API 密钥</span><span className="provider-row__meta">永不进入备份包</span></span></div>
            </div>
            <div className="detail-actions detail-actions--switches">
              {/* M9⑩：备份加密已接真（AES-256-GCM，密码派生 10 万轮 SHA-256；导出 .xuyuenc） */}
              <label className="switch-row" data-testid="p13-encrypt">
                <span>备份加密（用密码加密导出，忘记密码无法恢复）</span>
                <input type="checkbox" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} />
              </label>
              {encrypt ? (
                <>
                  <label className="field" data-testid="p13-encrypt-pw">
                    <span className="field__label">备份密码（至少 6 位）</span>
                    <input className="field__input" type="password" value={encPw} autoComplete="new-password"
                      placeholder="导出与导入都要用它" onChange={(e) => setEncPw(e.target.value)} />
                  </label>
                  <label className="field" data-testid="p13-encrypt-pw2">
                    <span className="field__label">再输一遍密码</span>
                    <input className="field__input" type="password" value={encPw2} autoComplete="new-password"
                      placeholder="两次要一致" onChange={(e) => setEncPw2(e.target.value)} />
                  </label>
                </>
              ) : null}
            </div>
            <p className="placeholder-note" data-testid="p13-nokey-note">
              API Key 永不进备份：服务商地址与模型配置会随备份导出，恢复后请在「模型服务」重填 Key。
            </p>
            {!Object.values(sections).some(Boolean) ? (
              <p className="form-error" role="alert" data-testid="p13-export-empty">
                至少勾选一项才能导出。
              </p>
            ) : null}
            <div className="form-actions">
              <button
                type="button"
                className="primary-button"
                data-testid="p13-export"
                disabled={busy === "export" || !Object.values(sections).some(Boolean)}
                onClick={() => void doExport()}
              >
                {busy === "export" ? "导出中…" : "导出备份包"}
              </button>
            </div>
            {busy === "export" && exportProgress ? (
              <p className="placeholder-note" role="status" data-testid="p13-export-progress">
                {exportProgress.phase === "file"
                  ? `正在打包文件 ${exportProgress.filesDone}/${exportProgress.filesTotal}（已写 ${fmtBytes(exportProgress.bytesWritten)}）`
                  : exportProgress.phase === "manifest"
                    ? `正在收尾（已写 ${fmtBytes(exportProgress.bytesWritten)}）`
                    : `正在导出${exportProgress.table ? ` ${exportProgress.table}` : ""} ${exportProgress.rowsDone}/${exportProgress.rowsTotal} 行（已写 ${fmtBytes(exportProgress.bytesWritten)}）`}
              </p>
            ) : null}
            <p className="placeholder-note">无账号、无云同步：备份文件由你自己保管。只想导出一位朋友，去他的详情 ⋯ → 导出数据，可单独选人设 / 聊天 / 记忆 / 动态。</p>
            {exported ? (
              <div className="notice-card" data-testid="p13-export-result">
                <Icon name="check" size={16} />
                <span>
                  已生成 {exported.fileName}（{fmtBytes(exported.sizeBytes)}），保存于应用私有目录 exports/。
                </span>
                <button type="button" className="ghost-button ghost-button--sm" data-testid="p13-share" disabled={busy === "share"} onClick={() => void shareExport()}>
                  系统分享 / 保存到文件
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {seg === "import" ? (
          <>
            {/* 导入备份（O2A 先预览 + O3A 冲突二选一） */}
            {/* M9⑩：加密备份导入需填密码（明文备份留空即可） */}
            <label className="field" data-testid="p13-import-pw">
              <span className="field__label">备份密码（仅加密备份 / 加密 .xuyu 包需要）</span>
              <input className="field__input" type="password" value={importPw} autoComplete="off"
                placeholder="明文备份留空即可" onChange={(e) => setImportPw(e.target.value)} />
            </label>
            {/* M9⑩：单朋友 .xuyu 包导入入口（格式/加密/内容在预览里核对） */}             <div className="form-actions">               <button type="button" className="ghost-button" data-testid="p13-pack-import"                 disabled={packBusy} onClick={() => packRef.current?.click()}>                 {packBusy ? "解析中…" : "恢复单朋友数据包（.xuyu）"}               </button>               <input ref={packRef} type="file" accept=".xuyu,.json,application/json" hidden                 data-testid="p13-pack-import-input"                 onChange={(e) => {                   const f = e.target.files?.[0];                   if (f) void onPickPack(f);                   e.target.value = "";                 }} />             </div>
            <div className="form-actions">
              <button type="button" className="ghost-button" data-testid="p13-import" disabled={busy === "preview"} onClick={() => fileRef.current?.click()}>
                {busy === "preview" ? "解析中…" : "选择备份文件"}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept=".zip,.xuyuenc,application/zip"
                hidden
                data-testid="p13-import-input"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void onPickFile(f);
                  e.target.value = "";
                }}
              />
            </div>
            {packBusy && uploadProgress ? (
              <p className="placeholder-note" role="status" data-testid="p13-pack-upload-progress">
                正在读取单朋友数据包 {fmtBytes(uploadProgress.sent)} / {fmtBytes(uploadProgress.total)}
              </p>
            ) : null}
            {busy === "preview" && uploadProgress ? (
              <p className="placeholder-note" role="status" data-testid="p13-upload-progress">
                正在读取备份文件 {fmtBytes(uploadProgress.sent)} / {fmtBytes(uploadProgress.total)}
              </p>
            ) : null}
            {busy === "import" && importProgress ? (
              <p className="placeholder-note" role="status" data-testid="p13-import-progress">
                {importProgress.phase === "file"
                  ? `正在恢复文件 ${importProgress.filesDone}/${importProgress.filesTotal}`
                  : `正在导入${importProgress.table ? ` ${importProgress.table}` : ""} ${importProgress.rowsDone}/${importProgress.rowsTotal} 行`}
              </p>
            ) : null}
            {report ? (
              <div className="notice-card" data-testid="p13-import-report">
                <Icon name="check" size={16} />
                <span>
                  导入完成（{report.mode === "merge" ? "合并" : "覆盖"}）：{Object.entries(report.imported).map(([t, n]) => `${t} ${n}`).join("、")}
                  {report.migratedFrom != null ? `；已从旧格式 v${report.migratedFrom} 自动迁移` : ""}
                  ；快照已留存，可回滚。
                </span>
              </div>
            ) : null}
            {report && (report.fileErrors?.length ?? 0) > 0 ? (
              <div className="notice-card notice-card--warn" data-testid="p13-import-file-errors">
                <Icon name="alert" size={16} />
                <span>
                  {report.fileErrors.length} 个文件未能恢复（数据不受影响）：
                  {report.fileErrors.slice(0, 3).join("；")}
                  {report.fileErrors.length > 3 ? " 等" : ""}
                </span>
              </div>
            ) : null}

          </>
        ) : null}

        {seg === "auto" ? (
          <>
            {/* 自动备份（O5A） */}
            <div className="detail-actions detail-actions--switches">
              <label className="switch-row" data-testid="p13-auto-enabled">
                <span>自动备份<small>在本机留最近 5 份快照，仅存本机，不上传</small></span>
                <input
                  type="checkbox"
                  checked={autoEnabled}
                  onChange={(e) => setAuto("backup.auto_enabled", e.target.checked ? "1" : "0")}
                />
              </label>
            </div>
            <div className="detail-actions detail-actions--switches">
              <label className="switch-row" data-testid="p13-auto-on-exit">
                <span>每次退出自动备份<small>开启后切到后台或退出时自动备份，本机留最近 5 份快照。</small></span>
                <input type="checkbox" checked={autoOnExit}
                  onChange={(e) => {
                    setAutoOnExit(e.target.checked);
                    void api.settingSet("backup.auto_on_exit", e.target.checked ? "1" : "0")
                      .then(() => { if (e.target.checked) void backupApi.autoRun(5, 0).then((p) => { if (p) { setToast("已自动备份一份（本地保留）"); refresh(); } }).catch(() => undefined); })
                      .catch(() => { setAutoOnExit(!e.target.checked); setToast("设置保存失败，已还原"); });
                  }} />
              </label>
            </div>
            <p className="hint-line">自动备份固定保留最近 3 份、间隔 7 天（简洁核心，不再单独设置）。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" data-testid="p13-snapshot-now" disabled={snapBusy}
                onClick={async () => {
                  setSnapBusy(true);
                  try {
                    const path = await backupApi.autoRun(5, 0);
                    setToast(path ? "已创建快照（本机快照目录，自动快照保留最近 5 份）" : "快照创建未执行，请稍后重试");
                    refresh();
                  } catch (e) { setToast(`创建快照失败：${String(e)}`); } finally { setSnapBusy(false); }
                }}>{snapBusy ? "创建中…" : "立即创建快照"}</button>
            </div>
            <p className="hint-line">手动快照与导入前自动快照统一存本机快照目录，下方列表全部可回滚。</p>
            {/* 本机快照（手动 + 导入前自动，统一目录） */}
            <h3 className="section-title">本机快照</h3>
            {snapshots.length === 0 ? (
              <p className="placeholder-note" data-testid="p13-snapshots-empty">暂无快照（导入备份前会自动留一份，也可立即创建）。</p>
            ) : (
              <div className="entry-list" data-testid="p13-snapshots">
                {snapshots.map((s) => (
                  <div className="provider-row" key={s.name}>
                    <Icon name="history" size={20} />
                    <span className="provider-row__text">
                      <span className="provider-row__name">快照 {fmtTimeMs(s.atMs)}</span>
                      <span className="provider-row__meta">{fmtBytes(s.sizeBytes)} · 覆盖式恢复</span>
                    </span>
                    <button
                      type="button"
                      className="ghost-button ghost-button--sm"
                      data-testid={`p13-rollback-${s.atMs}`}
                      onClick={() => setRollbackTarget(s)}
                    >
                      回滚
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}

        {seg === "interop" ? (
          <>
            {/* 桌面互通说明（O6A：文案与真实能力一致） */}
            <div className="notice-card" data-testid="p13-desktop-note">
              <Icon name="monitor" size={16} />
              <span>
                与桌面版手动互通：没有账号与云同步，导出桌面格式文件拷到电脑上导入，反过来也一样。密钥两边都不进文件，导入前自动快照可回滚。
              </span>
            </div>
            <div className="detail-actions" data-testid="p13-desktop-actions">
                <button
                  type="button"
                  className="ghost-button"
                  data-testid="p13-desktop-export"
                  disabled={busy === "desktopExport"}
                  onClick={() => void doDesktopExport()}
                >
                  {busy === "desktopExport" ? "导出中…" : "导出为桌面格式"}
                </button>
                <label className="ghost-button" data-testid="p13-desktop-import" aria-disabled={busy === "desktop"}>
                  {busy === "desktop" ? "解析中…" : "导入桌面版数据"}
                  <input
                    type="file"
                    accept=".zip,application/zip"
                    hidden
                    data-testid="p13-desktop-import-input"
                    disabled={busy === "desktop"}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void onPickDesktopFile(f);
                      e.target.value = "";
                    }}
                  />
                </label>
            </div>
            <p className="placeholder-note" data-testid="p13-obl-note">
              说明：本页不含存储占用/缓存清理功能。
            </p>
          </>
        ) : null}
      </div>

      {/* 导入预览（O2A：内容构成/来源版本/Key 重填明示） */}
      {/* M9⑩：单朋友包预览 → 合并 / 覆盖恢复 */}
      {packPreview ? (
        <Sheet onClose={closePackPreview} testId="p13-pack-preview" closeDisabled={packBusy} title={<>恢复这位朋友</>}>
          <p className="hint-line">
            {packPreview.fileName} · {packPreview.view.encrypted ? "已加密（密码验证通过）" : "未加密"} ·
            来自絮语 {packPreview.view.appVersion}（格式 {packPreview.view.format}）
          </p>
          <p className="hint-line" data-testid="p13-pack-friend">朋友：{packPreview.view.friendName}</p>
          <ul className="perm-list" data-testid="p13-pack-counts">
            {Object.entries(packPreview.view.counts).map(([t, n]) => (
              <li key={t}>
                <Icon name="check" size={14} /> {t}：{n} 条
              </li>
            ))}
            {Object.keys(packPreview.view.counts).length === 0 ? <li>暂无可恢复的内容</li> : null}
            {packPreview.view.imageFiles > 0 ? (
              <li>
                <Icon name="check" size={14} /> 动态图片：{packPreview.view.imageFiles} 个
              </li>
            ) : null}
          </ul>
          {packBusy && importProgress ? (
            <p className="hint-line" role="status" data-testid="p13-pack-import-progress">
              {importProgress.phase === "file"
                ? `正在恢复文件 ${importProgress.filesDone}/${importProgress.filesTotal}`
                : `正在导入${importProgress.table ? ` ${importProgress.table}` : ""} ${importProgress.rowsDone}/${importProgress.rowsTotal} 行`}
            </p>
          ) : null}
          <div className="leave-actions">
            <button type="button" className="ghost-button" data-testid="p13-pack-merge"
              disabled={packBusy} onClick={() => void doPackImport("merge")}>
              合并恢复（保留现有数据）
            </button>
            <button type="button" className="ghost-button" data-testid="p13-pack-overwrite"
              disabled={packBusy} onClick={() => void doPackImport("overwrite")}>
              覆盖恢复（先留快照，可回滚）
            </button>
            <button type="button" className="ghost-button" disabled={packBusy} onClick={closePackPreview}>取消</button>
          </div>
        </Sheet>
      ) : null}

      {preview ? (
        <Sheet onClose={() => setPreview(null)} testId="p13-preview-dialog" title={<>导入预览</>}>
            <p className="field-note">
              {preview.fileName} · 来自絮语 {preview.view.appVersion}（格式 v{preview.view.formatVersion}
              {preview.view.needsMigration ? "，导入时自动迁移" : ""}）· {fmtTimeMs(preview.view.createdAt)}
            </p>
            <ul className="perm-list" data-testid="p13-preview-counts">
              {Object.entries(preview.view.counts).map(([t, n]) => (
                <li key={t}>
                  <Icon name="check" size={14} /> {t}：{n} 条
                </li>
              ))}
              {Object.keys(preview.view.counts).length === 0 ? <li>暂无可导入的内容</li> : null}
              {preview.view.imageFiles > 0 ? (
                <li>
                  <Icon name="check" size={14} /> 动态图片：{preview.view.imageFiles} 个
                </li>
              ) : null}
              {preview.view.pluginFiles > 0 ? (
                <li>
                  <Icon name="check" size={14} /> 插件文件：{preview.view.pluginFiles} 个
                </li>
              ) : null}
            </ul>
            {preview.view.providersNeedKey > 0 ? (
              <p className="form-error" data-testid="p13-preview-keynote">
                备份不含 API Key：导入后 {preview.view.providersNeedKey} 个服务商需重填 Key。
              </p>
            ) : null}
            <p className="placeholder-note">导入前会自动为当前数据留快照，失败不动现有数据，可回滚。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setPreview(null)}>
                取消
              </button>
              <button type="button" className="primary-button" data-testid="p13-preview-next" onClick={() => setConflict(true)}>
                继续导入
              </button>
            </div>
        </Sheet>
      ) : null}

      {/* 冲突弹窗（O3A：合并 / 覆盖 二选一） */}
      {conflict && preview ? (
        <Sheet onClose={() => setConflict(false)} testId="p13-conflict-dialog" closeDisabled={busy === "import"} title={<>选择导入方式</>}>
            <p>检测到现有数据，两种方式都先自动留快照：</p>
            <div className="form-actions form-actions--column">
              <button
                type="button"
                className="ghost-button"
                data-testid="p13-import-merge"
                disabled={busy === "import"}
                onClick={() => void doImport("merge")}
              >
                合并：同名保留备份内容、新增追加（服务商 Key 保留本地）
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={busy === "import"} testId="p13-import-overwrite" onConfirm={() => void doImport("overwrite")}>
                覆盖：清空当前数据后完整恢复备份
              </HoldConfirmButton>
            </div>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={busy === "import"} onClick={() => setConflict(false)}>
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {rollbackTarget ? (
        <Sheet
          onClose={() => setRollbackTarget(null)}
          testId="p13-rollback-dialog"
          closeOnMask={false}
          closeDisabled={rollbackBusy}
          title={<>回滚到这份快照？</>}
        >
          <p className="form-error">
            将用 {fmtTimeMs(rollbackTarget.atMs)} 的快照覆盖当前数据；回滚前会自动再留一份当前快照，随时能滚回来。
          </p>
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={rollbackBusy} onClick={() => setRollbackTarget(null)}>
              取消
            </button>
            <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={rollbackBusy} testId="p13-rollback-confirm" onConfirm={() => {
                if (rollbackBusy) return;
                const target = rollbackTarget;
                setRollbackBusy(true);
                void backupApi
                  .rollback(target.name)
                  .then((rep) => {
                    setRollbackTarget(null);
                    setReport(rep);
                    setToast("已回滚到该快照");
                    refresh();
                  })
                  .catch((e) => setToast(String(e)))
                  .finally(() => setRollbackBusy(false));
              }}>
              {rollbackBusy ? "回滚中…" : "确认回滚"}
            </HoldConfirmButton>
          </div>
        </Sheet>
      ) : null}

      {scanPending ? (
        <ExportScanSheet
          report={scanPending}
          busy={busy === "export"}
          onCancel={() => setScanPending(null)}
          onConfirm={() => {
            setScanPending(null);
            void doExport(true);
          }}
        />
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="p13-toast" onClick={() => setToast(null)}>
          {toast}
        </div>
      ) : null}
    </section>
  );
}
