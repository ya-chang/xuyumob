// P15 关于（M3，R1B–R5B 全 B）：版本信息 / 官网 / 不放三项 / 手动检查更新 /
// 下载哈希校验拒绝 / 更新日志跳网页 / 反馈入口 / 复制诊断信息。
// 检查更新只手动触发（S1B）；不在启动/进入时自动请求（S5B）。
// M4 审计②：版本信息全部构建注入（Rust app_info + vite define），删「开源」区（S5B），
// apkUrl 走 https + 官方域名白名单，诊断信息复制前先弹预览。
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { appInfo, type AppInfoView } from "../lib/api";
import { goBack, type TabKey } from "../lib/router";
import "../styles/social.css";

const UPDATE_MANIFEST = "https://xuyu.lxi.be/mobile/version.json";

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
    }
  | { phase: "downloading"; pct: number }
  | { phase: "verified"; path: string }
  | { phase: "rejected"; message: string };

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function buildDiagnostic(info: AppInfoView | null): string {
  return [
    `絮语 Xuyu ${info?.version ?? __APP_VERSION__} (${info?.versionCode ?? "未知"})`,
    `构建日期 ${__BUILD_DATE__} / 数据格式 v${info?.dataFormatVersion ?? "?"}（schema ${info?.schemaVersion ?? "?"}）`,
    `平台 Android（WebView ${navigator.userAgent.includes("Android") ? "arm64" : "desktop"}）`,
    `屏幕 ${window.screen.width}x${window.screen.height} @${window.devicePixelRatio}`,
    `语言 ${navigator.language}`,
    "说明：本诊断信息仅含版本与运行环境，不含聊天记录、人设内容与 API Key。",
  ].join("\n");
}

export function AboutPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [update, setUpdate] = useState<UpdateState>({ phase: "idle" });
  const [copied, setCopied] = useState(false);
  const [info, setInfo] = useState<AppInfoView | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);

  // M4 审计②：版本/构建/数据格式版本由 Rust 构建注入读取，禁手写常量。
  useEffect(() => {
    appInfo().then(setInfo).catch(() => setInfo(null));
  }, []);

  const currentCode = info?.versionCode ?? 0;

  const checkUpdate = async () => {
    setUpdate({ phase: "checking" });
    try {
      const res = await fetch(UPDATE_MANIFEST, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const infoJson = (await res.json()) as {
        version?: string;
        versionCode?: number;
        apkUrl?: string;
        sha256?: string;
        changelogUrl?: string;
      };
      if (!infoJson.versionCode || !infoJson.apkUrl || !infoJson.sha256) throw new Error("更新清单格式不完整");
      if (!isTrustedApkUrl(infoJson.apkUrl)) {
        throw new Error("更新清单中的下载地址不在官方域名白名单内，已拒绝");
      }
      if (infoJson.versionCode <= currentCode) {
        setUpdate({ phase: "latest" });
        return;
      }
      setUpdate({
        phase: "available",
        version: infoJson.version ?? `(${infoJson.versionCode})`,
        apkUrl: infoJson.apkUrl,
        sha256: infoJson.sha256,
        changelogUrl: infoJson.changelogUrl ?? "https://xuyu.lxi.be/mobile/changelog",
      });
    } catch (e) {
      setUpdate({ phase: "error", message: String(e) });
    }
  };

  // 下载 + SHA-256 校验：不一致立即拒绝、删除临时文件，不触发安装。
  const download = async (apkUrl: string, expect: string) => {
    setUpdate({ phase: "downloading", pct: 0 });
    try {
      const res = await fetch(apkUrl);
      if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
      const total = Number(res.headers.get("content-length") ?? 0);
      const chunks: Uint8Array[] = [];
      let received = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (total > 0) setUpdate({ phase: "downloading", pct: Math.round((received / total) * 100) });
      }
      const buf = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.length;
      }
      const actual = await sha256Hex(buf.buffer);
      if (actual.toLowerCase() !== expect.toLowerCase()) {
        // 拒绝安装：不落盘、不发起安装，仅展示两端哈希前 12 位便于核对。
        setUpdate({
          phase: "rejected",
          message: `安全校验未通过，已拒绝安装（期望 ${expect.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）。请从官方渠道重新下载。`,
        });
        return;
      }
      // 哈希一致：安装包已完整校验（未落盘即未持久化）。完整签名校验与
      // 一键调起系统安装器（FileProvider/REQUEST_INSTALL_PACKAGES）为 M4 边界。
      setUpdate({ phase: "verified", path: apkUrl.split("/").pop() ?? "update.apk" });
    } catch (e) {
      setUpdate({ phase: "error", message: String(e) });
    }
  };

  return (
    <section className="secondary-page" data-testid="secondary-P15" data-page-id="P15">
      <PageHeader title="关于絮语" onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P15" />
      <div className="page-scroll" data-testid="secondary-scroll-P15">
        <div className="about-hero">
          <div className="about-hero__logo">絮</div>
          <div className="about-hero__name">絮语 Xuyu</div>
          <div className="about-hero__version" data-testid="p15-version">
            {info?.version ?? __APP_VERSION__}（{info?.versionCode ?? "…"}）· 构建 {__BUILD_DATE__} · 数据格式 v{info?.dataFormatVersion ?? "?"}
          </div>
        </div>

        <div className="entry-list">
          <a className="provider-row" href="https://xuyu.lxi.be" target="_blank" rel="noreferrer" data-testid="p15-site">
            <Icon name="globe" size={20} />
            <span className="provider-row__text">
              <span className="provider-row__name">官网</span>
              <span className="provider-row__meta">xuyu.lxi.be（新窗口打开）</span>
            </span>
            <Icon name="chevron-right" size={18} className="entry-row__chevron" />
          </a>
          <a
            className="provider-row"
            href="https://github.com/ya-chang/xuyumob/issues"
            target="_blank"
            rel="noreferrer"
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
              <span>发现新版本 {update.version}（当前 {info?.version ?? __APP_VERSION__}）</span>
              <div className="form-actions">
                <a className="ghost-button" href={update.changelogUrl} target="_blank" rel="noreferrer" data-testid="p15-changelog">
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
              正在下载…{update.pct}%
            </p>
          ) : null}
          {update.phase === "verified" ? (
            <p className="field-note" data-testid="p15-verified">
              更新包（{update.path}）SHA-256 校验通过，内容与官方清单一致。
              一键调起系统安装器与 APK 签名完整验签为 M4 边界，请通过下载页完成安装。
            </p>
          ) : null}
          {update.phase === "rejected" ? (
            <p className="form-error" data-testid="p15-rejected">
              {update.message}
            </p>
          ) : null}
        </div>

        <h3 className="section-title">反馈</h3>
        <div className="detail-actions">
          <button
            type="button"
            className="ghost-button"
            data-testid="p15-copy-diag"
            onClick={() => setDiagOpen(true)}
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

      {/* M4 审计②：诊断信息复制前先弹预览，明示全部内容再复制 */}
      {diagOpen ? (
        <div className="sheet-mask" data-testid="p15-diag-dialog" onClick={() => setDiagOpen(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <h2 className="sheet__title">诊断信息预览</h2>
            <p className="placeholder-note">以下内容将复制到剪贴板（不含聊天/人设/Key）：</p>
            <pre className="diag-preview" data-testid="p15-diag-preview">
              {buildDiagnostic(info)}
            </pre>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setDiagOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="p15-diag-confirm"
                onClick={async () => {
                  await navigator.clipboard.writeText(buildDiagnostic(info)).catch(() => undefined);
                  setDiagOpen(false);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                确认复制
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
