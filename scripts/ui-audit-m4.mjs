// M4 UI 审计（无头 Chrome + CDP + 构造 mock 数据，不需要真机）。
// 覆盖 M4 页：P13 数据备份（三档 + 深色）/ P15 关于（更新全链路交互流）。
// 数据为 UI 审计构造 mock（零真实 Token/零联网业务），截图验证布局与交互结构。
//
// 用法：npm run build:renderer && node scripts/ui-audit-m4.mjs
// 产物：docs/evidence/screens/m4-*.png、docs/evidence/ui-audit-m4.json

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "out", "renderer");
const screensDir = path.join(repoRoot, "docs", "evidence", "screens");
const resultFile = path.join(repoRoot, "docs", "evidence", "ui-audit-m4.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9467;
const cdpPort = 9468;

const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".mp3": "audio/mpeg" };

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let p = decodeURIComponent((req.url || "/").split("?")[0]);
      if (p === "/") p = "/index.html";
      const file = path.join(distDir, p);
      if (!file.startsWith(distDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": mime[path.extname(file)] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function launchChrome() {
  const args = [
    "--headless=new", `--remote-debugging-port=${cdpPort}`, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--window-size=390,820", "--hide-scrollbars", "--force-device-scale-factor=2",
    "--user-data-dir=" + path.join(repoRoot, "tmp", `chrome-m4-${port}`),
    "about:blank",
  ];
  const proc = spawn(chromePath, args, { stdio: "ignore" });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome 启动超时")), 15000);
    const poll = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page && page.webSocketDebuggerUrl) {
          clearTimeout(timer);
          resolve({ proc, wsUrl: page.webSocketDebuggerUrl });
          return;
        }
      } catch {}
      setTimeout(poll, 300);
    };
    poll();
  });
}

async function connectCdp(wsUrl) {
  let id = 0;
  const pending = new Map();
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  return {
    send(method, params = {}) {
      const msgId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(msgId, { resolve, reject });
        ws.send(JSON.stringify({ id: msgId, method, params }));
      });
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 构造 mock（UI 审计专用）：P13 备份 / P15 更新链路。
const MOCK_INJECT = `(() => {
  const now = Date.now();
  const mock = {
    conversation_list: [{
      friendId: "f1", name: "小语（示例）", remark: null, avatar: null,
      wakeStart: "07:00", wakeEnd: "23:00", pinned: false, muted: false, unread: 1,
      draft: null, draftQuote: null, lastPreview: "今天天气不错？", lastRole: "assistant",
      lastStatus: "done", lastMessageAt: now - 3600000, modelBound: true,
    }],
    friend_list: [{ id: "f1", name: "小语（示例）", avatar: null, signature: "示例朋友",
      remark: null, tags: "[]", groupName: "我的朋友", wakeStart: "07:00", wakeEnd: "23:00", modelBound: true }],
    setting_get: null, setting_set: null, provider_list: [], friends_unbound: [],
    search_all: { friends: [], messages: [] }, moment_list: [], moment_count: 0,
    me_profile_get: { name: "我", avatar: null, signature: "今天也很好" },
    relation_stats: { daysSinceMet: 3, messageCount: 12, memoryCount: 4, totalTokens: 1234 },
    global_stats: { friendCount: 1, messageCount: 12, momentCount: 1, totalTokens: 12345,
      monthInputTokens: 4200, monthOutputTokens: 2100, monthTotalTokens: 6300, monthTurns: 12, unreturnedUsageTurns: 0 },
    app_info: { version: "1.0.0", versionCode: 1000004, buildDate: "2026-12-19", dataFormatVersion: 1,
      schemaVersion: 4, keystoreBackend: "mock", platform: "android" },
    // P13
    backup_stats: { friendCount: 3, messageCount: 128, momentCount: 6, totalBytes: 24117248, lastBackupAt: now - 86400000 },
    backup_snapshot_list: [{ name: "snapshot-" + (now - 7200000) + ".xuyu-backup.zip", atMs: now - 7200000, sizeBytes: 1048576 }],
    backup_export: { b64: "", fileName: "xuyu-backup-20261219.zip", savedPath: "exports/xuyu-backup-20261219.zip", sizeBytes: 1048576 },
    backup_auto_run: null,
    // P15 更新链路（M4-C）
    update_check: { manifest: { version: "1.0.1", versionCode: 1000005,
      apkUrl: "https://github.com/ya-chang/xuyumob/releases/download/v1.0.1/xuyu-1.0.1-universal-release.apk",
      sha256: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
      minSystem: "Android 10 (API 29)", releaseNotes: "示例更新说明（构造数据）" },
      isNewer: true, currentVersionCode: 1000004 },
    update_download: { path: "updates/xuyu-1.0.1-universal-release.apk", sizeBytes: 14594744, sha256Ok: true },
    update_verify_signature: { ok: true, current: "1316d13f…", target: "1316d13f…" },
    update_install: { ok: true, launched: true },
  };
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd) => {
      if (Object.prototype.hasOwnProperty.call(mock, cmd)) {
        return JSON.parse(JSON.stringify(mock[cmd]));
      }
      return null;
    },
  };
})();`;

async function main() {
  if (!fs.existsSync(path.join(distDir, "index.html"))) throw new Error("缺少 out/renderer/index.html");
  await fsp.mkdir(screensDir, { recursive: true });
  const server = await startServer();
  const chrome = await launchChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK_INJECT });

  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const waitReady = async () => {
    for (let i = 0; i < 80; i++) {
      if (await evaluate("Boolean(window.__XUYU_READY__)")) return;
      await sleep(100);
    }
    throw new Error("页面未在 8s 内 ready");
  };
  const shot = async (name) => {
    const r = await cdp.send("Page.captureScreenshot", { format: "png" });
    await fsp.writeFile(path.join(screensDir, name), Buffer.from(r.data, "base64"));
  };

  const report = { generatedAt: new Date().toISOString(), note: "M4 构造 mock 数据驱动的 UI 审计截图（非业务实测数据）", pages: {}, flows: {}, consoleErrors: [] };
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  const auditExpr = `(() => {
    const root = document.documentElement;
    const visible = (el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" &&
        !el.closest('[data-active="false"]') && !el.closest('[aria-hidden="true"]');
    };
    const items = [...document.querySelectorAll('button, input:not([type="checkbox"]), a[href], [role="button"]')].filter(visible);
    const touches = items.map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-testid') || el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
    }).filter((x) => x.w < 44 || x.h < 44);
    const clipped = [...document.querySelectorAll('.page-scroll *')].filter((el) => {
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.right > window.innerWidth + 0.5 || r.left < -0.5;
    }).slice(0, 5).map((el) => String(el.className || el.tagName));
    return {
      hasHScroll: root.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth,
      innerWidth: window.innerWidth, docScrollWidth: root.scrollWidth,
      touchViolations: touches, clippedElements: clipped,
      h1Visible: [...document.querySelectorAll('h1')].filter(visible).map((h) => h.textContent),
    };
  })()`;

  const P13_ENTER = `document.querySelector('[data-testid="tab-me"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid="entry-p13"]').click();`;
  const P15_ENTER = `document.querySelector('[data-testid="tab-me"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid="entry-p15"]').click();`;

  // P13 三档浅色
  for (const width of [360, 390, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await evaluate(`(async () => { ${P13_ENTER} })()`);
    await sleep(350);
    const audit = await evaluate(auditExpr);
    report.pages[`p13-backup-${width}`] = audit;
    check(!audit.hasHScroll, `p13@${width} 横向滚动`);
    check(audit.clippedElements.length === 0, `p13@${width} 元素越界`);
    check(audit.h1Visible.length === 1, `p13@${width} 标题数 ${audit.h1Visible.length} ≠ 1`);
    await shot(`m4-p13-backup-${width}.png`);
  }

  // P13 深色 390
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await evaluate(`localStorage.setItem('xuyu.theme', JSON.stringify({ dark: 'dark', accent: '#2f6fed', smooth: 50, fontScale: 100, chatBg: null }));`);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await evaluate(`(async () => { ${P13_ENTER} })()`);
  await sleep(350);
  report.pages["p13-backup-390-dark"] = await evaluate(auditExpr);
  await shot("m4-p13-backup-390-dark.png");

  // P13 导出流程（分项勾选默认全勾 → 导出 → 结果卡）
  await evaluate(`(async () => {
    const btn = document.querySelector('[data-testid="p13-export"]');
    if (btn) btn.click();
    await new Promise(r=>setTimeout(r,400));
  })()`);
  await sleep(200);
  report.flows.p13ExportResultCard = await evaluate(`Boolean(document.querySelector('[data-testid="p13-export-result"]'))`);
  await shot("m4-p13-export-flow.png");
  const allChecked = await evaluate(`[...document.querySelectorAll('[data-testid^="p13-section-"] input')].map(x=>x.checked)`);
  report.flows.p13SectionsDefaultAllChecked = allChecked;
  check(allChecked.every(Boolean), "P13 分项勾选默认应全勾");

  // P15 更新全链路交互流：检查 → 下载 → 校验签名并安装
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await evaluate(`(async () => { ${P15_ENTER} })()`);
  await sleep(300);
  await evaluate(`document.querySelector('[data-testid="p15-check-update"]').click();`);
  await sleep(500);
  report.flows.p15Available = await evaluate(`Boolean(document.querySelector('[data-testid="p15-available"]'))`);
  check(report.flows.p15Available, "P15 检查更新应出现新版本卡");
  await shot("m4-p15-update-available.png");
  await evaluate(`document.querySelector('[data-testid="p15-download"]').click();`);
  await sleep(600);
  report.flows.p15Verified = await evaluate(`Boolean(document.querySelector('[data-testid="p15-verified"]'))`);
  check(report.flows.p15Verified, "P15 下载后应出现校验通过卡");
  await shot("m4-p15-update-verified.png");
  await evaluate(`document.querySelector('[data-testid="p15-install"]').click();`);
  await sleep(500);
  report.flows.p15InstallMsg = await evaluate(`document.querySelector('[data-testid="p15-install-msg"]')?.textContent || ""`);
  await shot("m4-p15-update-install.png");

  report.failures = failures;
  report.passed = failures.length === 0;
  await fsp.writeFile(resultFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failures }, null, 2));
  chrome.proc.kill();
  server.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
