// M5 UI 审计（无头 Chrome + CDP + 构造 mock，不需要真机）。
// 覆盖 P01–P15 全部 15 页：390 浅色/深色逐页截图 + 360/412 抽查 + 关键交互流（P13 导出、P07 表单、P15 更新）。
// 深链直达各页（SPA fallback），数据为构造 mock（零真实 Token/零联网业务）。
//
// 用法：npm run build:renderer && node scripts/ui-audit-m5.mjs
// 产物：docs/evidence/screens/m5-*.png、docs/evidence/ui-audit-m5.json

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "out", "renderer");
const screensDir = path.join(repoRoot, "docs", "evidence", "screens");
const resultFile = path.join(repoRoot, "docs", "evidence", "ui-audit-m5.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9469;
const cdpPort = 9470;

const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".mp3": "audio/mpeg" };

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let p = decodeURIComponent((req.url || "/").split("?")[0]);
      if (p === "/") p = "/index.html";
      let file = path.join(distDir, p);
      // SPA fallback：非静态文件一律回 index.html（深链直达二级页）
      if (!file.startsWith(distDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(distDir, "index.html");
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
    "--user-data-dir=" + path.join(repoRoot, "tmp", `chrome-m5-${port}`),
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
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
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

const MOCK_INJECT = `(() => {
  const now = Date.now();
  const friend = { id: "f1", name: "小语", avatar: null, signature: "今天也要开心", remark: "小语",
    tags: "[]", groupName: "我的朋友", wakeStart: "07:00", wakeEnd: "23:00", modelBound: true,
    persona: "温柔体贴，喜欢听你说话。", personality: "温柔细腻", background: "青梅竹马", status: "",
    scenario: "日常相处", firstMessage: "今天过得怎么样呀？", catchphrase: "嘿嘿", tts: { enabled: false },
    lorebook: [], promptPack: "" };
  const messages = [
    { id: "m1", friendId: "f1", role: "user", content: "今天有点累。", contentType: "text", status: "done",
      totalTokens: 12, meta: null, createdAt: now - 3600000, updatedAt: now - 3600000 },
    { id: "m2", friendId: "f1", role: "assistant", content: "辛苦啦，要不要休息一下？我陪你聊会儿天。",
      contentType: "text", status: "done", totalTokens: 36, meta: { usage: { input: 80, output: 36 } },
      createdAt: now - 3500000, updatedAt: now - 3500000 },
    { id: "m3", friendId: "f1", role: "user", content: "好呀，我们聊聊今天的天气。", contentType: "text",
      status: "done", totalTokens: 14, meta: null, createdAt: now - 3400000, updatedAt: now - 3400000 },
    { id: "m4", friendId: "f1", role: "assistant", content: "今天晴，适合出去走走。", contentType: "text",
      status: "done", totalTokens: 20, meta: { usage: { input: 120, output: 20 } },
      createdAt: now - 3300000, updatedAt: now - 3300000 },
  ];
  const moments = [
    { id: "mo1", author: "me", authorFriendId: null, authorName: "我", authorAvatar: null,
      content: "今天拍到的晚霞，分享给大家。", images: [], thumbs: [], location: "杭州",
      likeCount: 3, commentCount: 1, likedByMe: true, createdAt: now - 7200000 },
  ];
  const mock = {
    conversation_list: [{ friendId: "f1", name: "小语", remark: null, avatar: null, wakeStart: "07:00",
      wakeEnd: "23:00", pinned: false, muted: false, unread: 1, draft: null, draftQuote: null,
      lastPreview: "今天晴，适合出去走走。", lastRole: "assistant", lastStatus: "done",
      lastMessageAt: now - 3300000, modelBound: true }],
    friend_list: [friend],
    friend_get: { full: friend, lorebook: [], modelBinding: null },
    friends_unbound: [],
    chat_init: { friendId: "f1", name: "小语", avatar: null, wakeStart: "07:00", wakeEnd: "23:00",
      bound: true, model: "demo-model", messages: messages.slice(0, 2), contextSummary: null,
      usage: { input: 80, output: 36 } },
    chat_messages: messages,
    setting_get: null,
    setting_set: null,
    provider_list: [{ id: "pr1", name: "示例服务商", baseUrl: "https://api.example.com/v1",
      model: "demo-model", enabled: true, sortOrder: 0, hasKey: true, keyRef: "k1",
      lastTest: { ok: true, latencyMs: 230 }, meta: {} }],
    provider_usage: [],
    provider_models: [{ id: "demo-model", name: "demo-model" }],
    provider_test: { ok: true, latencyMs: 210 },
    search_all: { friends: [], messages: [] },
    message_friend: "f1",
    moment_list: moments,
    moment_get: moments[0],
    moment_count: 1,
    relation_stats: { daysSinceMet: 3, messageCount: 12, memoryCount: 4, totalTokens: 1234 },
    global_stats: { friendCount: 1, messageCount: 12, momentCount: 1, totalTokens: 12345,
      monthInputTokens: 4200, monthOutputTokens: 2100, monthTotalTokens: 6300, monthTurns: 12,
      unreturnedUsageTurns: 0 },
    me_profile_get: { name: "我", avatar: null, signature: "今天也很好" },
    app_info: { version: "1.0.0", versionCode: 1000005, buildDate: "2026-12-20", dataFormatVersion: 1,
      schemaVersion: 4, keystoreBackend: "mock", platform: "android" },
    plugin_list: [
      { id: "demo-emoji", name: "示例表情包", version: "1.0.0", kind: "emoji", author: "社区",
        description: "示例表情包（构造数据）", permissions: ["net"], enabled: true, installedAt: now },
      { id: "demo-theme", name: "示例主题", version: "1.1.0", kind: "theme", author: "社区",
        description: "示例主题包（构造数据）", permissions: [], enabled: true, installedAt: now },
    ],
    plugin_prompt_entries: [["低压力安慰", "先回应情绪，再轻声询问需要。"]],
    plugin_emoji_images: [],
    plugin_registry_fetch: { source_url: "https://example.com", items: [] },
    app_lock_set_config: { ok: true },
    app_lock_auth: { ok: true },
    app_notify_post: { ok: true },
    app_notify_request: { granted: true, requested: true },
    app_notify_granted: { granted: true },
    theme_bg_save: "bgfile:/mock/bg.img",
    theme_bg_remove: null,
    system_set_appearance: null,
    play_notify_sound: true,
    // P13 备份
    backup_stats: { friendCount: 3, messageCount: 128, momentCount: 6, totalBytes: 24117248,
      lastBackupAt: now - 86400000 },
    backup_snapshot_list: [{ name: "snapshot-" + (now - 7200000) + ".xuyu-backup.zip",
      atMs: now - 7200000, sizeBytes: 1048576 }],
    backup_export: { b64: "", fileName: "xuyu-backup-20261220.zip", savedPath: "exports/xuyu-backup-20261220.zip",
      sizeBytes: 1048576 },
    backup_preview: { createdAt: now, appVersion: "1.0.0", formatVersion: 1,
      sections: { friends: true, messages: true, momentsImages: true, plugins: true },
      view: { friends: 3, messages: 128, moments: 6, providers: 2, providersNeedKey: 2, memories: 44 },
      missing: [] },
    backup_import: { imported: { friends: 3, messages: 128, memories: 44 }, mode: "merge",
      snapshotPath: "backups/snapshot.xuyu-backup.zip", migratedFrom: null, fileErrors: [] },
    backup_auto_run: null,
    desktop_preview: { createdAt: now, appVersion: "0.9.0", formatVersion: 1,
      sections: { friends: true, messages: true, momentsImages: true, plugins: true },
      view: { friends: 2, messages: 195, moments: 0, providers: 2, providersNeedKey: 1, memories: 11 },
      missing: [] },
    desktop_import: { imported: { friends: 2, messages: 195, memories: 11, orphanFriends: 5 }, mode: "merge",
      snapshotPath: "backups/snapshot.xuyu-backup.zip", migratedFrom: null, fileErrors: [] },
    desktop_export: { b64: "", fileName: "xuyu-desktop-20261220.zip", savedPath: "exports/xuyu-desktop-20261220.zip",
      sizeBytes: 2097152 },
    // P15 更新
    update_check: { manifest: { version: "1.0.1", versionCode: 1000006,
      apkUrl: "https://github.com/ya-chang/xuyumob/releases/download/v1.0.1/xuyu-1.0.1-universal-release.apk",
      sha256: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
      minSystem: "Android 10 (API 29)", releaseNotes: "示例更新说明（构造数据）" },
      isNewer: true, currentVersionCode: 1000005 },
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

  const report = {
    generatedAt: new Date().toISOString(),
    note: "M5 构造 mock 数据驱动的全 15 页 UI 审计（非业务实测数据）",
    pages: {}, flows: {}, failures: [],
  };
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
    const items = [...document.querySelectorAll('button, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), a[href], [role="button"]')].filter(visible);
    // 字母索引条按提示词例外口径（可点区域 ≥24dp 即可，不做 44dp 要求）
    const touches = items.filter((el) => !el.classList.contains('alpha-index__item')).map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-testid') || el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
    }).filter((x) => x.w < 44 || x.h < 44).slice(0, 8);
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
      fontScale: getComputedStyle(document.body).fontSize,
    };
  })()`;

  // 全 15 页：390 浅色 + 390 深色
  const PAGES = [
    ["p01-messages", "/messages"],
    ["p02-contacts", "/contacts"],
    ["p03-moments", "/moments"],
    ["p04-me", "/me"],
    ["p05-chat", "/chat/f1"],
    ["p06-friend-detail", "/friend/f1"],
    ["p07-friend-edit", "/friend-edit/f1"],
    ["p08-friend-new", "/friend-new"],
    ["p09-moment-detail", "/moment/mo1"],
    ["p09p-moment-publish", "/moment-publish"],
    ["p10-appearance", "/appearance"],
    ["p11-plugins", "/plugins"],
    ["p12-model-service", "/model-service"],
    ["p13-backup", "/backup"],
    ["p14-settings", "/settings"],
    ["p15-about", "/about"],
  ];

  for (const theme of ["light", "dark"]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await evaluate(`localStorage.setItem('xuyu.theme', JSON.stringify({ dark: '${theme === "dark" ? "dark" : "light"}', accent: '#2f6fed', smooth: 50, fontScale: 100, chatBg: null }));`);
    for (const [name, route] of PAGES) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${route}` });
      await waitReady();
      await sleep(320);
      const audit = await evaluate(auditExpr);
      report.pages[`${name}-390-${theme}`] = audit;
      check(!audit.hasHScroll, `${name}@${theme} 横向滚动`);
      check(audit.clippedElements.length === 0, `${name}@${theme} 元素越界 ${JSON.stringify(audit.clippedElements)}`);
      await shot(`m5-${name}-390${theme === "dark" ? "-dark" : ""}.png`);
    }
  }

  // 360 / 412 抽查：P01 / P05 / P12
  for (const width of [360, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    for (const [name, route] of [["p01-messages", "/messages"], ["p05-chat", "/chat/f1"], ["p12-model-service", "/model-service"]]) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${route}` });
      await waitReady();
      await sleep(300);
      const audit = await evaluate(auditExpr);
      report.pages[`${name}-${width}`] = audit;
      check(!audit.hasHScroll, `${name}@${width} 横向滚动`);
      check(audit.clippedElements.length === 0, `${name}@${width} 元素越界`);
      await shot(`m5-${name}-${width}.png`);
    }
  }

  // 交互流 1：P13 导出（分项默认全勾 → 导出 → 结果卡）
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/backup` });
  await waitReady();
  await sleep(300);
  const allChecked = await evaluate(`[...document.querySelectorAll('[data-testid^="p13-section-"] input')].map(x=>x.checked)`);
  report.flows.p13SectionsDefaultAllChecked = allChecked;
  if (allChecked.length > 0) check(allChecked.every(Boolean), "P13 分项勾选默认应全勾");
  await evaluate(`document.querySelector('[data-testid="p13-export"]')?.click();`);
  await sleep(450);
  report.flows.p13ExportResultCard = await evaluate(`Boolean(document.querySelector('[data-testid="p13-export-result"]'))`);
  check(report.flows.p13ExportResultCard, "P13 导出结果卡应出现");
  await shot("m5-p13-export-flow.png");

  // 交互流 2：P07 编辑资料（结构化字段 + Tab 切换 + 保存栏）
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/friend-edit/f1` });
  await waitReady();
  await sleep(300);
  await evaluate(`document.querySelector('[data-testid="p07-tab-persona"]')?.click();`);
  await sleep(200);
  report.flows.p07PersonaFields = await evaluate(`Boolean(document.querySelector('[data-testid="p07-field-personality"]'))`);
  await shot("m5-p07-persona-tab.png");

  // 交互流 3：P15 更新链路（检查 → 下载 → 校验安装）
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/about` });
  await waitReady();
  await sleep(250);
  await evaluate(`document.querySelector('[data-testid="p15-check-update"]')?.click();`);
  await sleep(500);
  report.flows.p15Available = await evaluate(`Boolean(document.querySelector('[data-testid="p15-available"]'))`);
  check(report.flows.p15Available, "P15 检查更新应出现新版本卡");
  await shot("m5-p15-update-available.png");
  await evaluate(`document.querySelector('[data-testid="p15-download"]')?.click();`);
  await sleep(600);
  report.flows.p15Verified = await evaluate(`Boolean(document.querySelector('[data-testid="p15-verified"]'))`);
  check(report.flows.p15Verified, "P15 下载后应出现校验通过卡");
  await shot("m5-p15-update-verified.png");
  await evaluate(`document.querySelector('[data-testid="p15-install"]')?.click();`);
  await sleep(400);
  await shot("m5-p15-update-install.png");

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
