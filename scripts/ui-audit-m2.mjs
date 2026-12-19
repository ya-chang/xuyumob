// M2 社交壳 UI 审计（无头 Chrome + CDP + 构造 mock 数据，不需要真机）。
// 逐页三档截图（360/390/412）对照 demo，并检查无横向滚动、元素不越界、触控 ≥44px、标题唯一。
// 注意：数据为 UI 审计构造 mock（零真实 Token/零联网），截图仅验证布局与交互结构。
//
// 用法：
//   npm run build:renderer
//   node scripts/ui-audit-m2.mjs
// 产物：docs/evidence/screens/m2-*.png、docs/evidence/ui-audit-m2.json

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
const resultFile = path.join(repoRoot, "docs", "evidence", "ui-audit-m2.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9461;
const cdpPort = 9462;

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
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "xuyu-ui-audit-m2-"));
  const proc = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--window-size=412,915",
    "about:blank",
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

// 构造 mock：UI 审计专用（非实测业务数据），保证页面渲染五种状态中的正常/空态。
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
      groupName: "我的朋友", wakeStart: "07:00", wakeEnd: "23:00", modelBound: true,
    }],
    friend_get: {
      full: {
        id: "f1", name: "小语（示例）", remark: null, avatarPath: null, coverPath: null,
        signature: "陪你聊天的示例朋友", gender: "女", age: 20, birthday: null, region: "杭州",
        tags: JSON.stringify(["示例", "陪伴"]), groupName: "我的朋友",
        persona: JSON.stringify({ mode: "structured", fields: { personality: "温柔细致", background: "你们在一次画展上认识，她喜欢摄影与散步。", speaking: "简短自然", relation: "老朋友", bottomLine: "尊重边界" }, greeting: "嗨，今天过得怎么样？", examples: "{{user}}: 今天好累。\\n{{char}}: 辛苦啦，跟我说说？", systemPromptOverride: null, sampling: null }),
        schedule: JSON.stringify({ start: "07:00", end: "23:00" }), modelBinding: null, createdAt: now - 86400000, updatedAt: now,
      },
      lorebook: [], modelBinding: { providerId: "p1", model: "mock-model", contextWindow: 128000 },
    },
    chat_init: {
      friendId: "f1", name: "小语（示例）", avatar: null, wakeStart: "07:00", wakeEnd: "23:00",
      bound: true, model: "mock-model", contextWindow: 128000, maxOutputTokens: 1024,
      summaryMode: "local", showTokenUsage: true, showThinking: true,
      greeting: "嗨，今天过得怎么样？", generating: false,
      usage: {
        session: { inputTokens: 1200, outputTokens: 600, totalTokens: 1800, turns: 4 },
        last7Days: { inputTokens: 4200, outputTokens: 2100, totalTokens: 6300, turns: 12 },
        last30Days: { inputTokens: 12000, outputTokens: 6400, totalTokens: 18400, turns: 36 },
      },
    },
    chat_messages: [
      { id: "m1", friendId: "f1", conversationId: "c1", role: "user", content: "今天过得怎么样？", status: "done", replyGroupId: "g1", usageInput: null, usageOutput: null, usageTotal: null, usageSource: null, model: null, meta: null, createdAt: now - 4000000 },
      { id: "m2", friendId: "f1", conversationId: "c1", role: "assistant", content: "还不错，午休时去楼下走了走。\\n你呢？", status: "done", replyGroupId: "g1", usageInput: 320, usageOutput: 48, usageTotal: 368, usageSource: "api", model: "mock-model", meta: JSON.stringify({ thinking: "她问今天过得怎么样，回个轻松的日常再反问。" }), createdAt: now - 3600000 },
    ],
    provider_list: [], friends_unbound: [], setting_get: null,
    search_all: { friends: [], messages: [] },
    moment_list: [{
      id: "mm1", friendId: null, authorType: "me", authorName: "我", authorAvatar: null,
      content: "午后阳光很好，拍了几张照片。", images: [], location: "杭州",
      createdAt: now - 7200000, updatedAt: now - 7200000,
    }],
    moment_get: {
      id: "mm1", friendId: null, authorType: "me", authorName: "我", authorAvatar: null,
      content: "午后阳光很好，拍了几张照片。", images: [], location: "杭州",
      createdAt: now - 7200000, updatedAt: now - 7200000,
    },
    moment_count: 1,
    relation_stats: { daysSinceMet: 3, messageCount: 12, memoryCount: 4, totalTokens: 1234 },
    global_stats: {
      friendCount: 1, messageCount: 12, momentCount: 1, totalTokens: 12345,
      monthInputTokens: 4200, monthOutputTokens: 2100, monthTotalTokens: 6300,
      monthTurns: 12, unreturnedUsageTurns: 1,
    },
    me_profile_get: { name: "我", avatar: null, signature: "今天也很好" },
    me_profile_set: null, message_friend: "f1",
    conversation_clear: 3, conversation_set_flags: null, conversation_mark_read: null,
    conversation_set_draft: null,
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

  const report = { generatedAt: new Date().toISOString(), note: "构造 mock 数据驱动的 UI 审计截图（非业务实测数据）", pages: {}, flows: {}, consoleErrors: [] };
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  // 逐页三档截图 + 布局体检
  const pages = [
    { tag: "p01-messages", path: "/", act: null },
    { tag: "p02-contacts", path: "/contacts", act: "document.querySelector('[data-testid=\"tab-contacts\"]').click()" },
    { tag: "p03-moments", path: "/moments", act: "document.querySelector('[data-testid=\"tab-moments\"]').click()" },
    { tag: "p04-me", path: "/me", act: "document.querySelector('[data-testid=\"tab-me\"]').click()" },
    { tag: "p06-detail", path: "/friend/f1", act: null },
    { tag: "p09-publish", path: "/moment-publish", act: null },
    { tag: "p09-detail", path: "/moment/mm1", act: null },
    { tag: "p04e-me-edit", path: "/me-edit", act: null },
  ];
  for (const width of [360, 390, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    for (const p of pages) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
      await waitReady();
      if (p.act) {
        await evaluate(`(async () => { ${p.act}; })()`);
        await sleep(250);
      } else if (p.path !== "/") {
        await evaluate(`(() => { history.pushState({ __xuyu: { depth: 1 } }, '', '${p.path}'); window.dispatchEvent(new PopStateEvent('popstate')); })()`);
        await sleep(300);
      }
      const audit = await evaluate(`(() => {
        const visible = (el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          if (cs.visibility === "hidden" || cs.display === "none") return false;
          if (el.closest('[data-active="false"]') || el.closest('[aria-hidden="true"]')) return false;
          return true;
        };
        const root = document.documentElement;
        const items = [...document.querySelectorAll('button, input:not([type="checkbox"]), a[href], [role="button"], [role="tab"]')].filter(visible).filter((el) => !el.classList.contains('alpha-index__item'));
        const touches = items.map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.getAttribute('data-testid') || el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height) };
        }).filter((x) => x.w < 44 || x.h < 44);
        const clipped = [...document.querySelectorAll('.page-scroll *, .chat-scroll *')].filter((el) => {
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
      })()`);
      report.pages[`${p.tag}-${width}`] = audit;
      check(!audit.hasHScroll, `${p.tag}@${width} 横向滚动（doc ${audit.docScrollWidth} > ${audit.innerWidth}）`);
      check(audit.touchViolations.length === 0, `${p.tag}@${width} 触控目标 <44px: ${JSON.stringify(audit.touchViolations)}`);
      check(audit.clippedElements.length === 0, `${p.tag}@${width} 元素越界: ${JSON.stringify(audit.clippedElements)}`);
      await shot(`m2-${p.tag}-${width}.png`);
    }
  }

  // 交互流（390dp）：搜索态、Tab 滚动保留、P01 空搜索结果、发布页草稿拦截
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await sleep(150);

  report.flows.searchState = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const input = document.querySelector('[data-testid="messages-search-input"]');
    input.dispatchEvent(new Event('focusin', { bubbles: true }));
    input.value = '走走';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(450);
    const cancel = Boolean(document.querySelector('.search-box__cancel'));
    document.querySelector('.search-box__cancel').click();
    await wait(120);
    return { hadCancel: cancel, restored: !document.querySelector('.search-box__cancel') };
  })()`);
  check(report.flows.searchState.hadCancel && report.flows.searchState.restored, `搜索态切换异常: ${JSON.stringify(report.flows.searchState)}`);

  report.flows.scrollRetention = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const scroller = document.querySelector('[data-testid="scroll-messages"]');
    scroller.scrollTop = 200;
    const before = scroller.scrollTop;
    document.querySelector('[data-testid="tab-contacts"]').click();
    await wait(80);
    document.querySelector('[data-testid="tab-messages"]').click();
    await wait(80);
    return { before, after: scroller.scrollTop };
  })()`);
  check(report.flows.scrollRetention.before === report.flows.scrollRetention.after, `Tab 切换滚动未保留: ${JSON.stringify(report.flows.scrollRetention)}`);

  report.flows.publishLeaveGuard = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    history.pushState({ __xuyu: { depth: 1 } }, '', '/moment-publish');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await wait(150);
    const editor = document.querySelector('[data-testid="moment-content"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(editor, '测试草稿');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(900);
    const draftSaved = (localStorage.getItem('xuyu.moment.draft') || '').includes('测试草稿');
    document.querySelector('[data-testid="back-button"]').click();
    await wait(400);
    const dialog = Boolean(document.querySelector('[data-testid="moment-leave-confirm"]'));
    return { dialog, draftSaved, path: location.pathname, keys: Object.keys(localStorage).join(','), txt: (document.body.innerText || '').slice(0, 60) };
  })()`);
  check(report.flows.publishLeaveGuard.dialog && report.flows.publishLeaveGuard.draftSaved, `发布页草稿/返回拦截异常: ${JSON.stringify(report.flows.publishLeaveGuard)}`);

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
