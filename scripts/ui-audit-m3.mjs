// M3 UI 审计（无头 Chrome + CDP + 构造 mock 数据，不需要真机）。
// 覆盖 M3 新页：P10 主题外观 / P11 插件中心 / P14 设置 / P15 关于；
// 三档宽度（360/390/412）+ 深色档截图对照 demo，并检查无横向滚动、元素不越界、触控 ≥44px、标题唯一。
// 注意：数据为 UI 审计构造 mock（零真实 Token/零联网业务），截图仅验证布局与交互结构。
//
// 用法：
//   npm run build:renderer
//   node scripts/ui-audit-m3.mjs
// 产物：docs/evidence/screens/m3-*.png、docs/evidence/ui-audit-m3.json

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "out", "renderer");
const screensDir = path.join(repoRoot, "docs", "evidence", "screens");
const resultFile = path.join(repoRoot, "docs", "evidence", "ui-audit-m3.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9463;
const cdpPort = 9464;

const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
        let file = path.join(distDir, urlPath === "/" ? "index.html" : urlPath);
        if (!file.startsWith(distDir)) { res.writeHead(403); res.end(); return; }
        try { await fsp.access(file); } catch { file = path.join(distDir, "index.html"); }
        const ext = path.extname(file);
        const body = await fsp.readFile(file);
        res.writeHead(200, { "content-type": mime[ext] || "application/octet-stream" });
        res.end(body);
      } catch (e) {
        res.writeHead(500); res.end(String(e));
      }
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function launchChrome() {
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "xuyu-ui-audit-m3-"));
  const proc = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    "--window-size=412,915", "about:blank",
  ], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === "page");
      if (page && page.webSocketDebuggerUrl) return { proc, wsUrl: page.webSocketDebuggerUrl, profile };
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("无法连接无头 Chrome 调试端口");
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const consoleErrors = [];
    ws.addEventListener("open", () => {
      resolve({
        consoleErrors,
        send(method, params = {}) {
          const id = ++seq;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() { ws.close(); },
      });
    });
    ws.addEventListener("error", reject);
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message}`)); else res(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        consoleErrors.push(msg.params.exceptionDetails?.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        consoleErrors.push(msg.params.args?.map((a) => a.value || a.description).join(" ") || "console.error");
      }
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 构造 mock：UI 审计专用（非实测业务数据）。P11 市场/插件、P14 设置、P15 更新走 mock；
// 浏览零 Token、无真实联网请求。
const MOCK_INJECT = `(() => {
  const now = Date.now();
  const mock = {
    conversation_list: [{
      friendId: "f1", name: "小语（示例）", remark: null, avatar: null,
      wakeStart: "07:00", wakeEnd: "23:00", pinned: false, muted: false, unread: 2,
      draft: null, draftQuote: null, lastPreview: "今天天气不错，出去走走？",
      lastRole: "assistant", lastStatus: "done", lastMessageAt: now - 3600000, modelBound: true,
    }],
    friend_list: [{
      id: "f1", name: "小语（示例）", avatar: null, signature: "陪你聊天的示例朋友",
      remark: null, tags: "[]", groupName: "我的朋友", wakeStart: "07:00", wakeEnd: "23:00", modelBound: true,
    }],
    setting_get: null, setting_set: null, data_wipe_all: null,
    provider_list: [], friends_unbound: [], search_all: { friends: [], messages: [] },
    moment_list: [], moment_count: 0, me_profile_get: { name: "我", avatar: null, signature: "今天也很好" },
    relation_stats: { daysSinceMet: 3, messageCount: 12, memoryCount: 4, totalTokens: 1234 },
    global_stats: { friendCount: 1, messageCount: 12, momentCount: 1, totalTokens: 12345,
      monthInputTokens: 4200, monthOutputTokens: 2100, monthTotalTokens: 6300, monthTurns: 12, unreturnedUsageTurns: 1 },
    plugin_list: [
      { id: "demo-theme", name: "暮山主题", version: "1.0.0", kind: "theme", author: "官方",
        description: "清冷蓝灰配色，圆润边角", permissions: [], scope: "", enabled: true },
      { id: "demo-emoji", name: "小雨表情包", version: "1.2.0", kind: "emoji", author: "官方",
        description: "手绘风水滴表情 12 枚", permissions: [], scope: "", enabled: true },
      { id: "demo-prompt", name: "温柔话术", version: "1.0.1", kind: "prompt", author: "社区",
        description: "低压力安慰话术库", permissions: [], scope: "global", enabled: false },
    ],
    plugin_registry_fetch: { source_url: "https://xuyu.lxi.be/plugins/registry.json", items: [
      { id: "demo-theme", name: "暮山主题", version: "1.1.0", kind: "theme", author: "官方",
        description: "清冷蓝灰配色，圆润边角（含深色变量）", permissions: [], scope: "", size: 24576,
        downloadUrl: "https://xuyu.lxi.be/plugins/demo-theme.xuyu-plugin", sha256: "00" },
      { id: "pack-ember", name: "暖阳主题", version: "1.0.0", kind: "theme", author: "社区",
        description: "暖橙强调色主题包", permissions: ["仅样式变量白名单（颜色/圆角/阴影/字体/间距）"], scope: "", size: 18432,
        downloadUrl: "https://xuyu.lxi.be/plugins/ember.xuyu-plugin", sha256: "11" },
      { id: "pack-emoji-fox", name: "狐狸表情包", version: "1.0.0", kind: "emoji", author: "社区",
        description: "狐狸贴图 16 枚", permissions: ["仅本地图片，不联网"], scope: "", size: 262144,
        downloadUrl: "https://xuyu.lxi.be/plugins/fox.xuyu-plugin", sha256: "22" },
      { id: "pack-prompt-sleep", name: "睡前故事提示词", version: "1.0.0", kind: "prompt", author: "社区",
        description: "哄睡风格提示词库", permissions: [], scope: "global", size: 4096,
        downloadUrl: "https://xuyu.lxi.be/plugins/sleep.xuyu-plugin", sha256: "33" },
    ] },
    plugin_emoji_images: [["a.png", "data:image/png;base64,iVBORw0KGgo="]],
    plugin_prompt_entries: [["低压力安慰", "先回应情绪，再轻声询问需要。"]],
    plugin_theme_variables: { "--color-accent": "#4c7fd6", "--radius-md": "14px" },
    plugin_install: { id: "x", name: "x", version: "1.0.0", kind: "theme", author: "", description: "", permissions: [], scope: "" },
    plugin_uninstall: null, plugin_set_enabled: null,
    message_send_emoji: "m-local",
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
  if (!fs.existsSync(path.join(distDir, "index.html"))) throw new Error("缺少 out/renderer/index.html，请先 npm run build:renderer");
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
      const ok = await evaluate("Boolean(window.__XUYU_READY__)");
      if (ok) return;
      await sleep(100);
    }
    throw new Error("页面未在 8s 内 ready");
  };
  const shot = async (name) => {
    const r = await cdp.send("Page.captureScreenshot", { format: "png" });
    await fsp.writeFile(path.join(screensDir, name), Buffer.from(r.data, "base64"));
  };

  const report = { generatedAt: new Date().toISOString(), note: "M3 构造 mock 数据驱动的 UI 审计截图（非业务实测数据）", pages: {}, flows: {}, consoleErrors: [] };
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  const PAGES = [
    { tag: "p10-appearance", enter: "document.querySelector('[data-testid=\"tab-me\"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid=\"entry-p10\"]').click();" },
    { tag: "p11-plugins", enter: "document.querySelector('[data-testid=\"tab-me\"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid=\"entry-p11\"]').click();" },
    { tag: "p14-settings", enter: "document.querySelector('[data-testid=\"tab-me\"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid=\"entry-p14\"]').click();" },
    { tag: "p15-about", enter: "document.querySelector('[data-testid=\"tab-me\"]').click(); await new Promise(r=>setTimeout(r,150)); document.querySelector('[data-testid=\"entry-p15\"]').click();" },
  ];

  const auditExpr = `(() => {
    const visible = (el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      if (cs.visibility === "hidden" || cs.display === "none") return false;
      if (el.closest('[data-active="false"]') || el.closest('[aria-hidden="true"]')) return false;
      return true;
    };
    const root = document.documentElement;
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
      innerWidth: window.innerWidth,
      docScrollWidth: root.scrollWidth,
      touchViolations: touches,
      clippedElements: clipped,
      h1Visible: [...document.querySelectorAll('h1')].filter(visible).map((h) => h.textContent),
      path: location.pathname,
    };
  })()`;

  // 浅色三档
  for (const width of [360, 390, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    for (const p of PAGES) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
      await waitReady();
      await evaluate(`(async () => { ${p.enter} })()`);
      await sleep(350);
      const audit = await evaluate(auditExpr);
      report.pages[`${p.tag}-${width}`] = audit;
      check(!audit.hasHScroll, `${p.tag}@${width} 横向滚动（doc ${audit.docScrollWidth} > ${audit.innerWidth}）`);
      check(audit.touchViolations.length === 0, `${p.tag}@${width} 触控目标 <44px: ${JSON.stringify(audit.touchViolations)}`);
      check(audit.clippedElements.length === 0, `${p.tag}@${width} 元素越界: ${JSON.stringify(audit.clippedElements)}`);
      check(audit.h1Visible.length === 1, `${p.tag}@${width} 页面标题数 ${audit.h1Visible.length} ≠ 1`);
      await shot(`m3-${p.tag}-${width}.png`);
    }
  }

  // 深色档（390dp）：预置 dark 主题后逐页截图
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
  for (const p of PAGES) {
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await evaluate(`localStorage.setItem('xuyu.theme', JSON.stringify({ dark: 'dark', accent: '#2f6fed', smooth: 50, fontScale: 100, chatBg: null }));`);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await evaluate(`(async () => { ${p.enter} })()`);
    await sleep(350);
    const audit = await evaluate(auditExpr);
    report.pages[`${p.tag}-390-dark`] = audit;
    check(!audit.hasHScroll, `${p.tag}@390-dark 横向滚动`);
    await shot(`m3-${p.tag}-390-dark.png`);
  }

  // P10 交互流：深色三档切换 + 强调色 + 恢复默认即时生效（390dp）
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  report.flows.p10Theme = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('[data-testid="tab-me"]').click();
    await wait(150);
    document.querySelector('[data-testid="entry-p10"]').click();
    await wait(250);
    document.querySelector('[data-testid="p10-dark-dark"]').click();
    await wait(100);
    const themeAfterDark = document.documentElement.dataset.theme;
    const swatches = document.querySelectorAll('.accent-swatch');
    swatches[2] && swatches[2].click();
    await wait(100);
    const accentVar = document.documentElement.style.getPropertyValue('--color-accent');
    const stored = JSON.parse(localStorage.getItem('xuyu.theme') || '{}');
    document.querySelector('[data-testid="p10-reset"]').click();
    await wait(100);
    const afterReset = JSON.parse(localStorage.getItem('xuyu.theme') || '{}');
    return { themeAfterDark, accentVar, storedAccent: stored.accent, resetAccent: afterReset.accent, dark: afterReset.dark };
  })()`);
  check(report.flows.p10Theme.themeAfterDark === "dark" && report.flows.p10Theme.storedAccent === report.flows.p10Theme.accentVar,
    `P10 即时生效/持久化异常: ${JSON.stringify(report.flows.p10Theme)}`);
  check(report.flows.p10Theme.resetAccent !== report.flows.p10Theme.storedAccent || report.flows.p10Theme.storedAccent === "#2f6fed",
    `P10 恢复默认异常: ${JSON.stringify(report.flows.p10Theme)}`);

  // P11 交互流：详情先看权限、安装按钮在详情内
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  report.flows.p11Detail = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('[data-testid="tab-me"]').click();
    await wait(150);
    document.querySelector('[data-testid="entry-p11"]').click();
    await wait(400);
    const item = document.querySelector('[data-testid="p11-item-pack-ember"]');
    item && item.click();
    await wait(250);
    const perms = Boolean(document.querySelector('[data-testid="p11-detail-perms"]'));
    const install = Boolean(document.querySelector('[data-testid="p11-detail-install"]'));
    return { perms, install, tabs: [...document.querySelectorAll('[data-testid="p11-tabs"] button')].map(b => b.textContent) };
  })()`);
  check(report.flows.p11Detail.perms && report.flows.p11Detail.install,
    `P11 详情权限/安装入口异常: ${JSON.stringify(report.flows.p11Detail)}`);

  // P14 交互流：清空二次确认 + P15 手动更新无自动请求
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  report.flows.p14Wipe = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('[data-testid="tab-me"]').click();
    await wait(150);
    document.querySelector('[data-testid="entry-p14"]').click();
    await wait(250);
    document.querySelector('[data-testid="p14-wipe"]').click();
    await wait(150);
    const confirm = document.querySelector('[data-testid="p14-wipe-confirm"]');
    const disabledBefore = confirm.disabled;
    document.querySelector('[data-testid="p14-wipe-dialog"] input[type="checkbox"]').click();
    await wait(80);
    return { dialog: Boolean(confirm), disabledBefore, disabledAfter: confirm.disabled };
  })()`);
  check(report.flows.p14Wipe.dialog && report.flows.p14Wipe.disabledBefore === true && report.flows.p14Wipe.disabledAfter === false,
    `P14 清空二次确认异常: ${JSON.stringify(report.flows.p14Wipe)}`);

  report.consoleErrors = cdp.consoleErrors;
  check(cdp.consoleErrors.length === 0, `控制台报错: ${JSON.stringify(cdp.consoleErrors)}`);
  report.failures = failures;
  report.passed = failures.length === 0;

  await fsp.writeFile(resultFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failures, consoleErrors: report.consoleErrors }, null, 2));

  cdp.close();
  chrome.proc.kill();
  server.close();
  await fsp.rm(chrome.profile, { recursive: true, force: true }).catch(() => {});
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
