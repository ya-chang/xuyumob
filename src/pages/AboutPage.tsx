import { Sheet } from "../components/Sheet";
// P15 关于（M3，R1B–R5B 全 B）：版本信息 / 官网 / 不放三项 / 手动检查更新 /
// 下载哈希校验拒绝 / 更新日志跳网页 / 反馈入口 / 复制诊断信息。
// 检查更新只手动触发（S1B）；不在启动/进入时自动请求（S5B）。
// M4 审计②：版本信息全部构建注入（Rust app_info + vite define），删「开源」区（S5B），
// apkUrl 走 https + 官方域名白名单，诊断信息复制前先弹预览。
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { appInfo, logTail, updateApi, type AppInfoView } from "../lib/api";
import { goBack, type TabKey } from "../lib/router";

// 更新清单真源由 Rust update_check 维护（xuyu.lxi.be 镜像 + 仓库 raw 兜底），前端不留副本常量。

/** 更新包来源白名单（M4 审计②）：仅 https + 官方域名，其余一律拒绝下载。 */
const TRUSTED_APK_HOSTS = [
  "xuyu.lxi.be",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

export function isTrustedApkUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && TRUSTED_APK_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "latest" }
  | { phase: "error"; message: string }
  | {
      phase: "available";
      version: string;
      apkUrl: string;
      sha256: string;
      changelogUrl: string;
      releaseNotes: string;
    }
  | { phase: "downloading"; pct: number }
  | { phase: "verified"; path: string }
  | { phase: "rejected"; message: string };

function buildDiagnostic(info: AppInfoView | null, logTailText: string): string {
  return [
    `絮语 Xuyu ${info?.version ?? __APP_VERSION__} (${info?.versionCode ?? "未知"})`,
    `构建日期 ${__BUILD_DATE__} / 数据格式 v${info?.dataFormatVersion ?? "?"}（schema ${info?.schemaVersion ?? "?"}）`,
    `平台 Android（WebView ${navigator.userAgent.includes("Android") ? "arm64" : "desktop"}）`,
    `屏幕 ${window.screen.width}x${window.screen.height} @${window.devicePixelRatio}`,
    `语言 ${navigator.language}`,
    "说明：本诊断信息仅含版本、运行环境与最近日志（写入时已脱敏），不含聊天记录、人设内容与 API Key。",
    ...(logTailText ? ["— 最近日志 —", logTailText] : []),
  ].join("\n");
}

export function AboutPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [update, setUpdate] = useState<UpdateState>({ phase: "idle" });
  const [copied, setCopied] = useState(false);
  const [info, setInfo] = useState<AppInfoView | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagLog, setDiagLog] = useState("");

  // M4 审计②：版本/构建/数据格式版本由 Rust 构建注入读取，禁手写常量。
  useEffect(() => {
    appInfo().then(setInfo).catch(() => setInfo(null));
  }, []);

  const currentCode = info?.versionCode ?? 0;
  const [installMsg, setInstallMsg] = useState("");
  const [installing, setInstalling] = useState(false);
  const [diagError, setDiagError] = useState("");
  const [diagLoading, setDiagLoading] = useState(false);
  const [infoSheet, setInfoSheet] = useState<"privacy" | "license" | null>(null);

  // M4-C：检查更新走 Rust 清单链路（HTTPS 白名单 + 版本码比较）
  const checkUpdate = async () => {
    setUpdate({ phase: "checking" });
    try {
      const res = await updateApi.check(currentCode);
      const m = res.manifest;
      if (!isTrustedApkUrl(m.apkUrl)) {
        throw new Error("更新清单中的下载地址不在官方域名白名单内，已拒绝");
      }
      if (!res.isNewer) {
        setUpdate({ phase: "latest" });
        return;
      }
      setUpdate({
        phase: "available",
        version: m.version || `(${m.versionCode})`,
        apkUrl: m.apkUrl,
        sha256: m.sha256,
        changelogUrl: "https://xuyu.lxi.be/mobile/changelog",
        releaseNotes: m.releaseNotes ?? "",
      });
    } catch (e) {
      setUpdate({ phase: "error", message: String(e) });
    }
  };

  // M4-C：下载落盘 + SHA-256 与清单双校验（Rust 层）；不符即拒、文件删除不进安装。
  const download = async (apkUrl: string, expect: string) => {
    setUpdate({ phase: "downloading", pct: 0 });
    try {
      const res = await updateApi.download(apkUrl, expect);
      setUpdate({ phase: "verified", path: res.path });
    } catch (e) {
      setUpdate({ phase: "rejected", message: String(e) });
    }
  };

  // M4-C：Kotlin 签名校验（证书指纹比对）→ FileProvider 调起系统安装器
  const install = async (path: string) => {
    if (installing) return;
    setInstalling(true);
    setInstallMsg("正在校验 APK 签名…");
    try {
      const v = await updateApi.verifySignature(path);
      if (!v.ok) throw new Error("APK 签名与当前应用不一致，已拒绝安装");
      const r = await updateApi.install(path);
      setInstallMsg(r.launched ? "签名与哈希双重校验通过，已调起系统安装器" : "安装未调起");
    } catch (e) {
      setInstallMsg(`安装失败：${String(e)}`);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <section className="secondary-page" data-testid="secondary-P15" data-page-id="P15">
      <PageHeader title="关于絮语" onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P15" />
      <div className="page-scroll grouped-bg" data-testid="secondary-scroll-P15">
        <div className="about-hero">
          <div className="about-hero__logo">絮</div>
          <div className="about-hero__name">絮语 Xuyu</div>
          <div className="about-hero__version" data-testid="p15-version">
            版本 {info?.version ?? __APP_VERSION__} · 数据只在本机
            <br />构建 {info?.versionCode ?? "…"} · {__BUILD_DATE__} · 数据格式 v{info?.dataFormatVersion ?? "?"}
          </div>
        </div>

        <h3 className="section-title">更新</h3>
        <div className="detail-actions">
          <button
            type="button"
            className="ghost-button"
            data-testid="p15-check-update"
            onClick={() => void checkUpdate()}
            disabled={update.phase === "checking" || update.phase === "downloading"}
          >
            {update.phase === "checking" ? "正在检查更新…" : "检查更新（仅手动，不自动请求）"}
          </button>
          {update.phase === "latest" ? (
            <p className="field-note" data-testid="p15-latest">
              当前已是最新版本（{info?.version ?? __APP_VERSION__}）。
            </p>
          ) : null}
          {update.phase === "error" ? (
            <p className="form-error" data-testid="p15-error">
              检查失败：{update.message}
            </p>
          ) : null}
          {update.phase === "available" ? (
            <div className="notice-card" data-testid="p15-available">
              <Icon name="download" size={16} />
              <span>发现新版本 {update.version}（当前 {info?.version ?? __APP_VERSION__}）· 可更新</span>
              {update.releaseNotes ? (
                <pre className="diag-preview" data-testid="p15-release-notes">{update.releaseNotes}</pre>
              ) : null}
              <div className="form-actions">
                <a className="ghost-button" href={update.changelogUrl} target="_blank" rel="noopener noreferrer" data-testid="p15-changelog">
                  查看更新日志（网页）
                </a>
                <button
                  type="button"
                  className="primary-button"
                  data-testid="p15-download"
                  onClick={() => void download(update.apkUrl, update.sha256)}
                >
                  下载安装（先校验哈希）
                </button>
              </div>
            </div>
          ) : null}
          {update.phase === "downloading" ? (
            <p className="field-note" data-testid="p15-downloading">
              正在下载更新包，请稍候…
            </p>
          ) : null}
          {update.phase === "verified" ? (
            <div className="notice-card" data-testid="p15-verified">
              <Icon name="check" size={16} />
              <span>
                更新包已通过 SHA-256 官方清单哈希校验。
                安装前还会做 APK 签名比对（证书指纹一致才放行）。
              </span>
              <button
                type="button"
                className="primary-button"
                data-testid="p15-install"
                disabled={installing}
                onClick={() => void install(update.path)}
              >
                {installing ? "校验中…" : "校验签名并安装"}
              </button>
            </div>
          ) : null}
          {installMsg ? (
            <p className="field-note" data-testid="p15-install-msg">{installMsg}</p>
          ) : null}
          {update.phase === "rejected" ? (
            <p className="form-error" data-testid="p15-rejected">
              {update.message}
            </p>
          ) : null}
        </div>

        <div className="entry-list">
          <a className="provider-row" href="https://xuyu.lxi.be" target="_blank" rel="noopener noreferrer" data-testid="p15-site">
            <Icon name="globe" size={20} />
            <span className="provider-row__text">
              <span className="provider-row__name">官网与更新日志</span>
              <span className="provider-row__meta">xuyu.lxi.be（新窗口打开）</span>
            </span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </a>
          <a
            className="provider-row"
            href="https://github.com/ya-chang/xuyumob/issues"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="p15-issues"
          >
            <Icon name="message-square" size={20} />
            <span className="provider-row__text">
              <span className="provider-row__name">反馈问题</span>
              <span className="provider-row__meta">GitHub Issues（新窗口打开）</span>
            </span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </a>
        </div>

        <p className="placeholder-note">只手动检查，不自动联网；更新包来自官网。</p>
        <div className="entry-list">
          <button type="button" className="provider-row" data-testid="p15-privacy-entry" onClick={() => setInfoSheet("privacy")}>
            <Icon name="shield" size={20} />
            <span className="provider-row__text"><span className="provider-row__name">隐私说明</span></span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </button>
          <button type="button" className="provider-row" data-testid="p15-license-entry" onClick={() => setInfoSheet("license")}>
            <Icon name="info" size={20} />
            <span className="provider-row__text"><span className="provider-row__name">开源许可</span></span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </button>
        </div>

        <h3 className="section-title">运行日志</h3>
        <div className="detail-actions">
          <button type="button" className="ghost-button" data-testid="p15-log-load"
            onClick={() => { void logTail().then(setDiagLog).catch(() => setDiagLog("日志读取失败")); }}>
            查看最近日志（内联，已脱敏）
          </button>
          {diagLog ? <pre className="diag-preview" data-testid="p15-log-inline">{diagLog}</pre> : null}
        </div>

        <h3 className="section-title">反馈</h3>
        <div className="detail-actions">
          <button
            type="button"
            className="ghost-button"
            data-testid="p15-copy-diag"
            onClick={() => {
              setDiagError("");
              setDiagLoading(true);
              void logTail()
                .then((t) => setDiagLog(t))
                .catch(() => {
                  setDiagLog("");
                  setDiagError("日志读取失败，预览不含最近日志");
                })
                .finally(() => setDiagLoading(false));
              setDiagOpen(true);
            }}
          >
            复制诊断信息（不含聊天/人设/Key）
          </button>
          {copied ? (
            <p className="field-note" data-testid="p15-copied">
              已复制到剪贴板。
            </p>
          ) : null}
        </div>
      </div>

      {infoSheet === "privacy" ? (
        <Sheet onClose={() => setInfoSheet(null)} testId="p15-privacy-sheet" title={<>隐私说明</>}>
          <p className="field-note" data-testid="p15-privacy">
            朋友、聊天记录、记忆与动态只保存在本机。没有账号，没有云同步。聊天时只有对话内容发往你自己绑定的模型服务商；
            API 密钥存本机安全区，永不进入备份包。检查更新需手动触发，不自动联网。
          </p>
        </Sheet>
      ) : null}
      {infoSheet === "license" ? (
        <Sheet onClose={() => setInfoSheet(null)} testId="p15-license-sheet" title={<>开源许可</>}>
          <ul className="perm-list" data-testid="p15-license">
            <li>絮语移动端 · MIT</li>
            <li>Tauri · MIT / Apache-2.0</li>
            <li>SQLite · Public Domain</li>
          </ul>
          <p className="field-note">完整许可文本见各开源项目仓库。</p>
        </Sheet>
      ) : null}
      {/* M4 审计②：诊断信息复制前先弹预览，明示全部内容再复制 */}
      {diagOpen ? (
        <Sheet onClose={() => setDiagOpen(false)} testId="p15-diag-dialog" title={<>诊断信息预览</>}>
            <p className="placeholder-note">以下内容将复制到剪贴板（不含聊天/人设/Key）：</p>
            {diagError ? <p className="form-error" role="alert">{diagError}</p> : null}
            <pre className="diag-preview" data-testid="p15-diag-preview">
              {diagLoading ? "正在读取最近日志…" : buildDiagnostic(info, diagLog)}
            </pre>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setDiagOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="p15-diag-confirm"
                disabled={diagLoading}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(buildDiagnostic(info, diagLog));
                  } catch {
                    setDiagError("复制失败，请长按预览文本手动复制");
                    return;
                  }
                  setDiagOpen(false);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                确认复制
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}
