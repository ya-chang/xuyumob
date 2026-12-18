// 移动壳 Web 层 UI 自动审计（无头 Chrome + CDP，不需要真机）。
// 检查：360/390/412 三档宽度无横向滚动与截断、触控目标 ≥44px、四 Tab 切换保留滚动位置、
// 二级页返回正确且无底栏、键盘占位输入框聚焦时底栏隐藏不上浮、并输出三档+键盘态截图。
//
// 用法：
//   npm run build:renderer
//   node scripts/ui-audit.mjs
// 产物：docs/evidence/screens/*.png、docs/evidence/ui-audit.json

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
const resultFile = path.join(repoRoot, "docs", "evidence", "ui-audit.json");
const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9451;
const cdpPort = 9452;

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
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "xuyu-ui-audit-"));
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
        onMessage(handler) { ws.addEventListener("message", (ev) => handler(JSON.parse(ev.data))); },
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

async function main() {
  if (!fs.existsSync(path.join(distDir, "index.html"))) throw new Error("缺少 out/renderer/index.html，请先 npm run build:renderer");
  await fsp.mkdir(screensDir, { recursive: true });
  const server = await startServer();
  const chrome = await launchChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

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

  const report = { generatedAt: new Date().toISOString(), baseUrl: `http://127.0.0.1:${port}/`, widths: {}, flow: {}, keyboard: {}, consoleErrors: [] };
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  for (const width of [360, 390, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await sleep(120);

    const audit = await evaluate(`(() => {
      const visible = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        if (cs.visibility === "hidden" || cs.display === "none") return false;
        if (el.closest('[data-active="false"]') || el.closest('[aria-hidden="true"]') || el.closest('[inert]')) return false;
        return true;
      };
      const root = document.documentElement;
      const items = [...document.querySelectorAll('button, input, a[href], [role="button"], [role="tab"]')].filter(visible);
      const rects = items.map((el) => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName.toLowerCase(), testid: el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.className || '', w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
      });
      const touches = rects.filter((x) => x.w < 44 || x.h < 44);
      const clipped = [...document.querySelectorAll('.page-scroll *')].filter((el) => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.right > window.innerWidth + 0.5 || r.left < -0.5;
      }).slice(0, 5).map((el) => el.className || el.tagName);
      const tabbar = document.querySelector('[data-testid="tabbar"]');
      return {
        innerWidth: window.innerWidth,
        docScrollWidth: root.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        hasHScroll: root.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth,
        touchCount: rects.length,
        touchViolations: touches,
        clippedElements: clipped,
        visibleHeadings: [...document.querySelectorAll('h1')].filter(visible).map((h) => h.textContent),
        tabbarVisible: tabbar ? visible(tabbar) : false,
        tabbarBottom: tabbar ? Math.round(tabbar.getBoundingClientRect().bottom) : null,
        viewportHeight: window.innerHeight,
        versionLine: document.querySelector('[data-testid="version-line"]')?.textContent || null,
      };
    })()`);
    report.widths[width] = audit;
    check(!audit.hasHScroll, `${width}dp 出现横向滚动（doc ${audit.docScrollWidth} > ${audit.innerWidth}）`);
    check(audit.touchViolations.length === 0, `${width}dp 有触控目标 <44px: ${JSON.stringify(audit.touchViolations)}`);
    check(audit.clippedElements.length === 0, `${width}dp 有元素超出视口: ${JSON.stringify(audit.clippedElements)}`);
    check(audit.tabbarVisible, `${width}dp 一级页底栏不可见`);
    check(audit.visibleHeadings.length === 1, `${width}dp 可见 h1 数量应为 1，实际 ${audit.visibleHeadings.length}`);
    await shot(`shell-${width}.png`);
  }

  // ---- M1 验收⑨：P05/P07/P12 三档宽度截图（无真机，无头 Chrome 标注口径）----
  report.m1Pages = {};
  const m1Routes = [["/chat", "p05"], ["/friend-edit", "p07"], ["/model-service", "p12"]];
  for (const width of [360, 390, 412]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 2, mobile: true });
    for (const [route, tag] of m1Routes) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
      await waitReady();
      await evaluate(`(() => { history.pushState({ __xuyu: { depth: 1 } }, '', '${route}'); window.dispatchEvent(new PopStateEvent('popstate')); })()`);
      await sleep(300);
      const metrics = await evaluate(`(() => {
        const root = document.documentElement;
        return {
          hasHScroll: root.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth,
          innerWidth: window.innerWidth,
          docScrollWidth: root.scrollWidth,
        };
      })()`);
      report.m1Pages[`${tag}-${width}`] = metrics;
      check(!metrics.hasHScroll, `M1 ${tag}@${width}dp 出现横向滚动（doc ${metrics.docScrollWidth} > ${metrics.innerWidth}）`);
      await shot(`m1-${tag}-${width}.png`);
    }
  }

  // ---- 交互流程（在 390dp 下验证）----
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 820, deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await sleep(120);

  report.flow.scrollRetention = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const scroller = document.querySelector('[data-testid="scroll-messages"]');
    scroller.scrollTop = 240;
    const before = scroller.scrollTop;
    document.querySelector('[data-testid="tab-contacts"]').click();
    await wait(80);
    const midActive = document.querySelector('[data-testid="scroll-messages"]').closest('.tab-panel').getAttribute('data-active');
    const mid = scroller.scrollTop;
    document.querySelector('[data-testid="tab-moments"]').click();
    await wait(80);
    document.querySelector('[data-testid="tab-me"]').click();
    await wait(80);
    document.querySelector('[data-testid="tab-messages"]').click();
    await wait(80);
    const after = scroller.scrollTop;
    return { before, mid, midActive, after, preserved: before > 0 && mid === before && after === before };
  })()`);
  check(report.flow.scrollRetention.preserved, `Tab 切换未保留滚动位置: ${JSON.stringify(report.flow.scrollRetention)}`);

  report.flow.secondaryFromMessages = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('[data-testid="entry-chat"]').click();
    await wait(120);
    const entered = { path: location.pathname, tabbar: Boolean(document.querySelector('[data-testid="tabbar"]')), secondary: Boolean(document.querySelector('.secondary-page')) };
    document.querySelector('[data-testid="back-button"]').click();
    await wait(160);
    const back = { path: location.pathname, tabbar: Boolean(document.querySelector('[data-testid="tabbar"]')), activeTab: document.querySelector('[data-testid="tabbar"] .is-active')?.getAttribute('data-testid') || null };
    return { entered, back };
  })()`);
  check(report.flow.secondaryFromMessages.entered.tabbar === false, "进入 /chat 后底栏仍存在");
  check(report.flow.secondaryFromMessages.entered.secondary === true, "进入 /chat 后未渲染二级页");
  check(report.flow.secondaryFromMessages.back.tabbar === true && report.flow.secondaryFromMessages.back.activeTab === "tab-messages", `从 /chat 返回后未回到消息 Tab: ${JSON.stringify(report.flow.secondaryFromMessages.back)}`);

  report.flow.secondaryFromMeAndAllRoutes = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const routes = [
      ['/appearance', 'P10'], ['/plugins', 'P11'], ['/model-service', 'P12'],
      ['/backup', 'P13'], ['/settings', 'P14'], ['/about', 'P15'],
      ['/friend', 'P06'], ['/friend-edit', 'P07'], ['/friend-new', 'P08'], ['/moment', 'P09'],
    ];
    const out = [];
    for (const [route, pageId] of routes) {
      history.pushState({ __xuyu: { depth: 1 } }, '', route);
      window.dispatchEvent(new PopStateEvent('popstate'));
      await wait(90);
      const h1 = [...document.querySelectorAll('h1')].filter((h) => getComputedStyle(h).visibility !== 'hidden').map((h) => h.textContent);
      const hasSecondary = Boolean(document.querySelector('[data-testid="secondary-' + pageId + '"]'));
      const noTabbar = !document.querySelector('[data-testid="tabbar"]');
      const hasBack = Boolean(document.querySelector('[data-testid="back-button"]'));
      document.querySelector('[data-testid="back-button"]')?.click();
      await wait(120);
      const afterPath = location.pathname;
      out.push({ route, pageId, hasSecondary, noTabbar, hasBack, h1, afterPath });
    }
    return out;
  })()`);
  for (const r of report.flow.secondaryFromMeAndAllRoutes) {
    check(r.hasSecondary && r.noTabbar && r.hasBack, `二级页 ${r.route}(${r.pageId}) 渲染/底栏/返回按钮异常: ${JSON.stringify(r)}`);
    check(r.h1.length === 1, `二级页 ${r.route} 可见 h1 数量异常: ${JSON.stringify(r.h1)}`);
  }

  // 通过「我的」入口真实点击进入设置再返回
  report.flow.meEntryClickThrough = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('[data-testid="tab-me"]').click();
    await wait(80);
    document.querySelector('[data-testid="entry-p14"]').click();
    await wait(120);
    const entered = { path: location.pathname, secondary: Boolean(document.querySelector('[data-testid="secondary-P14"]')), noTabbar: !document.querySelector('[data-testid="tabbar"]') };
    document.querySelector('[data-testid="back-button"]').click();
    await wait(160);
    const back = { path: location.pathname, activeTab: document.querySelector('[data-testid="tabbar"] .is-active')?.getAttribute('data-testid') || null };
    return { entered, back };
  })()`);
  check(report.flow.meEntryClickThrough.entered.secondary && report.flow.meEntryClickThrough.back.activeTab === "tab-me", `我的→设置→返回 流程异常: ${JSON.stringify(report.flow.meEntryClickThrough)}`);

  // ---- 键盘态：占位输入框聚焦 → 底栏隐藏且不悬浮 ----
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await sleep(100);
  const probeRect = await evaluate(`(() => { const r = document.querySelector('[data-testid="keyboard-probe-input"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: probeRect.x, y: probeRect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: probeRect.x, y: probeRect.y, button: "left", clickCount: 1 });
  await sleep(500);
  const kb = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const root = document.documentElement;
    const input = document.querySelector('[data-testid="keyboard-probe-input"]');
    const tabbar = document.querySelector('[data-testid="tabbar"]');
    const openState = {
      focused: document.activeElement === input,
      attr: root.getAttribute('data-keyboard'),
      tabbarPresent: Boolean(tabbar),
      tabbarDisplay: tabbar ? getComputedStyle(tabbar).display : null,
      tabbarVisible: tabbar ? getComputedStyle(tabbar).display !== 'none' && tabbar.getBoundingClientRect().height > 0 : false,
      keyboardInsetVar: getComputedStyle(root).getPropertyValue('--keyboard-inset').trim(),
    };
    input.blur();
    await wait(160);
    const closedState = {
      attr: root.getAttribute('data-keyboard'),
      tabbarDisplay: tabbar ? getComputedStyle(tabbar).display : null,
    };
    // 进入 /chat 二级页：模拟键盘 inset 300px，验证聊天占位栏 padding-bottom 避让且无底栏
    history.pushState({ __xuyu: { depth: 1 } }, '', '/chat');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await wait(160);
    const composer = document.querySelector('[data-testid="chat-composer"]');
    const padBefore = composer ? parseFloat(getComputedStyle(composer).paddingBottom) : null;
    root.style.setProperty('--keyboard-inset', '300px');
    const padAfter = composer ? parseFloat(getComputedStyle(composer).paddingBottom) : null;
    root.style.removeProperty('--keyboard-inset');
    const chatState = { hasComposer: Boolean(composer), noTabbar: !document.querySelector('[data-testid="tabbar"]'), padBefore, padAfter };
    history.back();
    await wait(160);
    return { openState, closedState, chatState };
  })()`);
  report.keyboard = kb;
  check(kb.openState.focused, `占位输入框未获得焦点: ${JSON.stringify(kb.openState)}`);
  check(kb.openState.attr === "open", `聚焦占位输入框后 html[data-keyboard] 未变为 open: ${JSON.stringify(kb.openState)}`);
  check(kb.openState.tabbarVisible === false, `键盘弹起时底栏仍可见/上浮: ${JSON.stringify(kb.openState)}`);
  check(kb.closedState.attr !== "open" && kb.closedState.tabbarDisplay !== "none", `收起键盘后底栏未恢复: ${JSON.stringify(kb.closedState)}`);
  check(kb.chatState.hasComposer && kb.chatState.noTabbar, `/chat 占位输入栏或底栏状态异常: ${JSON.stringify(kb.chatState)}`);
  check(kb.chatState.padAfter - kb.chatState.padBefore >= 299, `/chat 输入栏未按 --keyboard-inset 避让: ${JSON.stringify(kb.chatState)}`);

  // 重新聚焦并截图键盘态
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
  await waitReady();
  await sleep(100);
  await evaluate(`(() => { const r = document.querySelector('[data-testid="keyboard-probe-input"]').getBoundingClientRect(); window.__probe = { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const pr = await evaluate("window.__probe");
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pr.x, y: pr.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pr.x, y: pr.y, button: "left", clickCount: 1 });
  await sleep(500);
  await shot("shell-390-keyboard.png");
  await evaluate(`document.querySelector('[data-testid="keyboard-probe-input"]').blur()`);

  report.consoleErrors = cdp.consoleErrors;
  check(cdp.consoleErrors.length === 0, `控制台报错: ${JSON.stringify(cdp.consoleErrors)}`);
  report.failures = failures;
  report.passed = failures.length === 0;

  await fsp.writeFile(resultFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failures, widths: report.widths, flow: report.flow, keyboard: report.keyboard, consoleErrors: report.consoleErrors }, null, 2));

  cdp.close();
  chrome.proc.kill();
  server.close();
  await fsp.rm(chrome.profile, { recursive: true, force: true }).catch(() => {});
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });