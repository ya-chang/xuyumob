// M5 长聊兼容矩阵（构造 mock，无真机/无真 Key）：单朋友 500 条消息长列表压测。
// 覆盖：消息列表滚动（顶/中/底三段截图）、DOM 健康（无横滚、节点数、滚动高度）、搜索长列表。
// 用法：npm run build:renderer && node scripts/longchat-audit.mjs
// 产物：docs/evidence/screens/m5-longchat-*.png、docs/evidence/longchat-audit.json

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "out", "renderer");
const screensDir = path.join(repoRoot, "docs", "evidence", "screens");
const resultFile = path.join(repoRoot, "docs", "evidence", "longchat-audit.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9471;
const cdpPort = 9472;
const MSG_COUNT = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let p = decodeURIComponent((req.url || "/").split("?")[0]);
      if (p === "/") p = "/index.html";
      let file = path.join(distDir, p);
      if (!file.startsWith(distDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(distDir, "index.html");
      }
      const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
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
    "--user-data-dir=" + path.join(repoRoot, "tmp", `chrome-longchat-${port}`),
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
    close: () => ws.close(),
  };
}

// 500 条消息 mock：交替 user/assistant，含长人设文本与 usage，时间递增。
const MOCK_INJECT = `(() => {
  const now = Date.now();
  const mkMsg = (i) => ({
    id: "lm" + i,
    friendId: "f1",
    role: i % 2 === 0 ? "user" : "assistant",
    content: i % 2 === 0
      ? "第 " + i + " 条：今天想和你聊聊最近的生活，有点长的用户消息用来压测列表滚动与换行。"
      : "第 " + i + " 条回复：好的呀，我听着呢。这条回复比较长，用来验证长文本换行、气泡宽度与滚动性能——" +
        "我们会聊到日常、心情、计划，以及一些稍微长一点的话题描述，确保 500 条规模下渲染稳定。",
    contentType: "text",
    status: "done",
    totalTokens: 20 + (i % 30),
    meta: i % 2 === 1 ? { usage: { input: 80 + i, output: 30 } } : null,
    createdAt: now - (MSG_COUNT - i) * 60000,
    updatedAt: now - (MSG_COUNT - i) * 60000,
  });
  const MSG_COUNT = ${MSG_COUNT};
  const messages = Array.from({ length: MSG_COUNT }, (_, i) => mkMsg(i));
  const friend = { id: "f1", name: "小语", avatar: null, signature: "今天也要开心", remark: "小语",
    tags: "[]", groupName: "我的朋友", wakeStart: "07:00", wakeEnd: "23:00", modelBound: true,
    persona: "温柔体贴。", personality: "温柔细腻", background: "青梅竹马", status: "",
    scenario: "日常相处", firstMessage: "今天过得怎么样呀？", catchphrase: "嘿嘿", tts: { enabled: false },
    lorebook: [], promptPack: "" };
  const mock = {
    conversation_list: [{ friendId: "f1", name: "小语", remark: null, avatar: null, wakeStart: "07:00",
      wakeEnd: "23:00", pinned: false, muted: false, unread: 0, draft: null, draftQuote: null,
      lastPreview: "第 499 条回复…", lastRole: "assistant", lastStatus: "done",
      lastMessageAt: now, modelBound: true }],
    friend_list: [friend],
    friend_get: { full: friend, lorebook: [], modelBinding: null },
    chat_init: { friendId: "f1", name: "小语", avatar: null, wakeStart: "07:00", wakeEnd: "23:00",
      bound: true, model: "demo-model", messages: messages.slice(-40), contextSummary: null,
      usage: { input: 80, output: 36 } },
    chat_messages: messages,
    setting_get: null,
    setting_set: null,
    search_all: { friends: [], messages: messages.slice(0, 20).map((m) => ({
      id: m.id, friendId: "f1", friendName: "小语", snippet: m.content.slice(0, 40), createdAt: m.createdAt })) },
    global_stats: { friendCount: 1, messageCount: MSG_COUNT, momentCount: 0, totalTokens: 24000,
      monthInputTokens: 4200, monthOutputTokens: 2100, monthTotalTokens: 6300, monthTurns: 12,
      unreturnedUsageTurns: 0 },
    app_info: { version: "1.0.0", versionCode: 1000005, buildDate: "2026-12-20", dataFormatVersion: 1,
      schemaVersion: 4, keystoreBackend: "mock", platform: "android" },
  };
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd) => Object.prototype.hasOwnProperty.call(mock, cmd)
      ? JSON.parse(JSON.stringify(mock[cmd])) : null,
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

  const result = {
    generatedAt: new Date().toISOString(),
    note: "M5 长聊压测：构造 mock 500 条消息（非业务实测数据），无真 Key/无真机",
    msgCount: MSG_COUNT,
    checks: {},
    failures: [],
  };
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  // —— P05 长列表三段截图 ——
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/chat/f1` });
  await waitReady();
  await sleep(600);
  await shot("m5-longchat-top.png");
  const mid = await evaluate(`(() => {
    const sc = document.querySelector('.chat-scroll') || document.querySelector('.page-scroll') || document.scrollingElement;
    sc.scrollTop = sc.scrollHeight / 2;
    return { scrollH: sc.scrollHeight, clientH: sc.clientHeight, msgNodes: document.querySelectorAll('.msg-row').length };
  })()`);
  await sleep(400);
  await shot("m5-longchat-mid.png");
  const bottom = await evaluate(`(() => {
    const sc = document.querySelector('.chat-scroll') || document.querySelector('.page-scroll') || document.scrollingElement;
    sc.scrollTop = sc.scrollHeight;
    return { msgNodes: document.querySelectorAll('.msg-row').length,
      hScroll: document.documentElement.scrollWidth > window.innerWidth,
      domNodes: document.querySelectorAll('*').length };
  })()`);
  await sleep(400);
  await shot("m5-longchat-bottom.png");

  result.checks.list = { ...mid, ...bottom };
  check(mid.msgNodes > 30, `消息渲染节点过少: ${mid.msgNodes}`);
  check(bottom.hScroll === false, "长列表出现横向滚动");

  // —— 搜索长列表 ——
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/messages` });
  await waitReady();
  await sleep(400);
  const search = await evaluate(`(() => {
    const input = document.querySelector('input[type="search"], input[placeholder*="搜索"]');
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '第 1 条');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return { hasInput: Boolean(input) };
  })()`);
  await sleep(600);
  await shot("m5-longchat-search.png");
  result.checks.search = search;
  check(search.hasInput, "搜索框未找到");

  result.failures = failures;
  result.passed = failures.length === 0;
  await fsp.writeFile(resultFile, JSON.stringify(result, null, 2));
  cdp.close();
  chrome.proc.kill();
  server.close();
  console.log(JSON.stringify({ passed: result.passed, failures, checks: result.checks }, null, 2));
  process.exit(result.passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
