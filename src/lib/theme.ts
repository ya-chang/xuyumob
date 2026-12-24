// P10 主题外观引擎（M3）：全部外观参数走设计变量（tokens.css），即时生效、持久化、可一键还原。
// 深色三档：跟随系统 / 浅色 / 深色（data-theme）；强调色、圆滑、字号、聊天背景、气泡样式。
// M4 审计④：主题包变量停用即移除；聊天背景落文件（data URL 静默失败已根治）；
// 状态栏/导航栏图标明暗随深色。
import { api, pluginApi, systemSetAppearance, themeBgLoad, themeBgRemove, themeBgSave } from "./api";
import { compressImage } from "./image";

export interface ThemeConfig {
  dark: "system" | "light" | "dark";
  accent: string; // 预设色板 hex
  smooth: number; // 0-100 圆滑程度（全局含导航栏/弹窗/输入栏）
  fontScale: number; // 85-130 应用字号（%）：唯一倍率 --font-scale，tokens --fs-* 阶梯同源乘算；系统字号（textZoom）在其外叠加
  chatBg: string | null; // 全局聊天背景（压缩后 data URL）
  /** P11 主题包叠加变量（白名单已在 Rust 侧校验，含 1.0.22 玻璃/气泡/基础色变量）；空对象=未启用主题包 */
  cssVars?: Record<string, string>;
  /** 1.0.27 链路修复：手调变量子集（cssVars 里属于用户而非主题包的键）。
   *  随主题镜像进 settings/备份，是恢复后区分「手调」与「包变量」的溯源；
   *  缺失（旧备份）时对账按手调键白名单保守保留，其余无包对应键清除。 */
  cssUserVars?: Record<string, string>;
  /** 1.0.27：已启用主题包叠加顺序（后者覆盖同名变量）。随主题进备份，
   *  恢复/换机后冲突赢家不翻转；localStorage packOrder 为运行时副本。 */
  packOrder?: string[];
}

/** 定版强调色五色（06 Demo）：蓝灰 / 松绿 / 陶土 / 黛紫 / 墨灰，全 App 唯一强调。 */
export const ACCENT_PRESETS: Array<[string, string]> = [
  ["#476b9c", "蓝灰"],
  ["#5f7d6a", "松绿"],
  ["#8d6a5f", "陶土"],
  ["#6a5f8d", "黛紫"],
  ["#4a4f55", "墨灰"],
];

export const DEFAULT_THEME: ThemeConfig = {
  dark: "system",
  accent: "#476b9c",
  smooth: 50,
  fontScale: 100,
  chatBg: null,
};

const KEY = "xuyu.theme";
const CHAT_BG_PREFIX = "xuyu.theme.chatBg.";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

export function loadTheme(): ThemeConfig {
  const cfg = readJson<ThemeConfig>(KEY, DEFAULT_THEME);
  // 旧默认强调色迁移到 Demo 蓝灰（用户手选其它预设不受影响）
  if (cfg.accent === "#2f6fed") cfg.accent = DEFAULT_THEME.accent;
  // 旧色板（岩灰/森绿/湖青/梦紫等非定版色）迁移到最接近的定版五色，不留色板外强调色
  const legacyAccent: Record<string, string> = {
    "#5b6472": "#4a4f55", "#3aa675": "#5f7d6a", "#2aa5b5": "#476b9c",
    "#8a5cf6": "#6a5f8d", "#e5484d": "#8d6a5f", "#e8833a": "#8d6a5f", "#d24a9c": "#6a5f8d",
  };
  if (legacyAccent[cfg.accent]) cfg.accent = legacyAccent[cfg.accent];
  // 形状校验：导入备份/localStorage 坏值不许把 NaN/任意字符串写进 CSS 变量
  if (cfg.dark !== "system" && cfg.dark !== "light" && cfg.dark !== "dark") cfg.dark = DEFAULT_THEME.dark;
  if (!/^#[0-9a-f]{6}$/i.test(cfg.accent ?? "")) cfg.accent = DEFAULT_THEME.accent;
  cfg.smooth = Number.isFinite(cfg.smooth) ? Math.min(100, Math.max(0, cfg.smooth)) : DEFAULT_THEME.smooth;
  cfg.fontScale = Number.isFinite(cfg.fontScale)
    ? Math.min(130, Math.max(85, cfg.fontScale))
    : DEFAULT_THEME.fontScale;
  if (typeof cfg.chatBg !== "string") cfg.chatBg = null;
  if (cfg.cssVars != null && (typeof cfg.cssVars !== "object" || Array.isArray(cfg.cssVars))) {
    cfg.cssVars = undefined;
  }
  if (cfg.cssUserVars != null && (typeof cfg.cssUserVars !== "object" || Array.isArray(cfg.cssUserVars))) {
    cfg.cssUserVars = undefined;
  }
  if (!Array.isArray(cfg.packOrder)) cfg.packOrder = undefined;
  else cfg.packOrder = [...new Set(cfg.packOrder.filter((x): x is string => typeof x === "string"))];
  return cfg;
}

let mirrorTimer: ReturnType<typeof setTimeout> | null = null;
let mirrorPending: string | null = null;

export function saveTheme(cfg: ThemeConfig): void {
  const json = JSON.stringify(cfg);
  try {
    localStorage.setItem(KEY, json);
  } catch {
    // 存储满忽略：外观不阻塞主流程
  }
  // M5 修复轮 P1-33：主题进备份——镜像到 settings 表（备份导出含 settings，
  // 恢复后由启动回填补齐 localStorage）。滑杆拖动会高频调用，镜像尾随合并
  // 250ms 只落最后一份（localStorage 已同步保存，冷启动不丢当前外观）。
  mirrorPending = json;
  if (mirrorTimer == null) {
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      const pending = mirrorPending;
      mirrorPending = null;
      if (pending != null) void api.settingSet("xuyu.theme", pending).catch(() => undefined);
    }, 250);
  }
  applyTheme(cfg);
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(71, 107, 156, ${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** M4 审计④：记录主题包实际写入过的变量，停用/更换时先 removeProperty 旧值，防叠加残留。 */
let appliedPackVars: string[] = [];

/** 背景原始值 → CSS url() 值（同步版：仅处理 data:/http 等内联值）。
 *  bgfile:<key> 为落盘文件引用（M4）；M5 修复轮 P1-29 起改经 chatBgCssAsync
 *  由后端读回 data URL（asset 协议保持禁用，缩小攻击面），同步版不再产出该分支。 */
export function bgToCss(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.startsWith("bgfile:")) return null;
  // 只接受本地图片 data URL：导入备份里塞的 http 外链背景会让每次打开聊天
  // 都向第三方发请求（隐私/流量），一律拒绝；引号转义防 SVG data URL 撑破 url()。
  if (!/^data:image\//i.test(raw)) return null;
  return `url("${raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, "")}")`;
}

/** 背景原始值 → CSS url() 值（异步版：bgfile: 走 data URL 回读）。 */
export async function bgToCssAsync(raw: string | null | undefined): Promise<string | null> {
  if (!raw) return null;
  if (raw.startsWith("bgfile:")) {
    try {
      const v = raw.slice(7);
      const key = (v.split(/[\\/]/).pop() ?? "global").replace(/\.img$/, "") || "global";
      const dataUrl = await themeBgLoad(key === "global" ? null : key);
      return bgToCss(dataUrl);
    } catch {
      return null;
    }
  }
  return bgToCss(raw);
}

/** 背景变更订阅（P1-29）：设置页改背景后，聊天页即时重取 data URL。 */
type BgListener = () => void;
const bgListeners = new Set<BgListener>();
export function onChatBgChanged(fn: BgListener): () => void {
  bgListeners.add(fn);
  return () => bgListeners.delete(fn);
}
function notifyChatBgChanged(): void {
  for (const fn of bgListeners) {
    try {
      fn();
    } catch {
      // 忽略单个订阅者异常
    }
  }
}

function isDarkNow(cfg: ThemeConfig): boolean {
  if (cfg.dark === "dark") return true;
  if (cfg.dark === "light") return false;
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  } catch {
    return true;
  }
}

let lastBgRaw: string | null | undefined;
let bgApplyGen = 0;
let lastAppearanceDark: boolean | null = null;

/** 全局应用主题：只写变量，不写死视觉常量（02 P10 固定规则）。 */
export function applyTheme(cfg: ThemeConfig): void {
  const root = document.documentElement;
  root.dataset.theme = cfg.dark;
  // P11 主题包变量先算好并清旧：旧序先写用户强调色、再 removeProperty 旧包
  // 变量，停用设过 --accent 的主题包会把用户强调色一并删掉（到下次 apply 才恢复）。
  const nextVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.cssVars ?? {})) {
    // 只接受 --自定义属性名 + 无 url()/expression/分号花括号的值，
    // 防备份回填的变量值带外链背景或撑破声明（主题包正常值是颜色/尺寸）。
    if (!/^--[a-zA-Z0-9-]+$/.test(k) || typeof v !== "string") continue;
    // 唯一例外：气泡变体图（引擎从包内 assets 读入的 data URI，洒金气泡）。
    // 只认 --bubble-bg-image + url(data:image/webp|png|jpeg;base64,...) 全串匹配，
    // 外链/其它变量带 url 一律仍拒。长度封顶：单图上限 512KB → base64 约 683K，
    // 备份里塞的超大 data URI 不进 CSSOM。
    if (k === "--bubble-bg-image" && v.length <= 720_000
      && /^url\(data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+\)$/.test(v)) {
      nextVars[k] = v;
      continue;
    }
    // 与 Rust 白名单同口径：反斜杠转义（\75rl(）、@import、image-set/cross-fade/
    // element/image( 内嵌外链、控制字符一律拒（备份回填路径不经 Rust 校验）。
    if (/url\s*\(|expression\s*\(|javascript:|image-set\s*\(|cross-fade\s*\(|element\s*\(|image\s*\(|;|{|}|<|>|\\|@|[\u0000-\u001f\u007f]/i.test(v)) continue;
    nextVars[k] = v;
  }
  for (const key of appliedPackVars) {
    if (!(key in nextVars)) root.style.removeProperty(key);
  }

  // 默认强调色不写内联变量：让 tokens.css 的亮/暗 --accent（#476b9c / #86a8cc）生效；
  // 用户手选预设时同时写 --accent 与 --color-accent 别名，两套消费方同源。
  if (cfg.accent === DEFAULT_THEME.accent) {
    for (const k of ["--accent", "--accent-soft", "--color-accent", "--color-accent-soft"]) {
      root.style.removeProperty(k);
    }
  } else {
    // 深色下浅色强调色对比度不足（墨灰仅2.15:1）：预设色给 light-dark 双值，深色档提亮至≥4.5:1
    const darkAccent: Record<string, string> = {
      "#5f7d6a": "#9db8a8", "#8d6a5f": "#c4a294", "#6a5f8d": "#a99cc4", "#4a4f55": "#a8adb3",
    };
    const dark = darkAccent[cfg.accent.toLowerCase()];
    const accentVal = dark ? `light-dark(${cfg.accent}, ${dark})` : cfg.accent;
    root.style.setProperty("--accent", accentVal);
    root.style.setProperty("--accent-soft", hexToRgba(cfg.accent, 0.12));
    root.style.setProperty("--color-accent", accentVal);
    root.style.setProperty("--color-accent-soft", hexToRgba(cfg.accent, 0.12));
  }

  // 主题包变量后应用覆盖用户强调色（停用即移除，见上方清旧顺序）
  for (const [k, v] of Object.entries(nextVars)) {
    root.style.setProperty(k, v);
  }
  appliedPackVars = Object.keys(nextVars);

  // 圆滑程度：smooth=0 直角倾向，50 为默认，100 最圆滑；全局圆角变量同比缩放。
  const smooth = Number.isFinite(cfg.smooth) ? Math.min(100, Math.max(0, cfg.smooth)) : DEFAULT_THEME.smooth;
  const f = 0.35 + (smooth / 100) * 1.3;
  // 基准圆角对齐 Demo 8/12/16/24（smooth=50 时 f=1，与 tokens.css 一致）
  root.style.setProperty("--radius-xs", `${Math.round(8 * f)}px`);
  root.style.setProperty("--radius-sm", `${Math.round(12 * f)}px`);
  root.style.setProperty("--radius-md", `${Math.round(16 * f)}px`);
  root.style.setProperty("--radius-lg", `${Math.round(24 * f)}px`);
  root.style.setProperty("--radius-smooth", `${Math.round(16 * f)}px`);
  root.style.setProperty("--radius-tabbar", `${Math.round(Math.min(24, 14 * f))}px`);

  // 字号单一口径：--font-scale 是唯一应用字号倍率，tokens.css 的 --fs-* 阶梯
  // 与 --font-* 别名全部由它乘算；系统字号（WebView textZoom）在其外叠加。
  // 旧版在此逐个写死 --font-xs/sm/md/lg/title 固定 px，与 --fs-* 双轨不一致，已移除并清残留。
  const s = (Number.isFinite(cfg.fontScale) ? Math.min(130, Math.max(85, cfg.fontScale)) : 100) / 100;
  root.style.setProperty("--font-scale", String(s));
  for (const k of ["--font-xs", "--font-sm", "--font-md", "--font-lg", "--font-title",
    "--font-size-font-xs", "--font-size-font-sm", "--font-size-font-md", "--font-size-font-lg", "--font-size-font-title"]) {
    root.style.removeProperty(k);
  }

  // 聊天背景（全局）：由 ChatPage 按 friends 覆盖优先级取用。
  // M5 修复轮 P1-29：文件引用走 data URL 回读（asset 协议保持禁用）。
  const inlineCss = bgToCss(cfg.chatBg);
  if (inlineCss) {
    root.style.setProperty("--chat-bg-image", inlineCss);
  } else if (!cfg.chatBg?.startsWith("bgfile:")) {
    root.style.removeProperty("--chat-bg-image");
  }
  // bgfile 回读是整图 data URL：同背景重复 applyTheme（滑杆/字号）不重读；
  // 代次守卫防旧背景异步回读覆盖新背景。
  if (cfg.chatBg !== lastBgRaw) {
    lastBgRaw = cfg.chatBg;
    const gen = ++bgApplyGen;
    void bgToCssAsync(cfg.chatBg).then((css) => {
      if (gen !== bgApplyGen) return;
      if (css) root.style.setProperty("--chat-bg-image", css);
      else if (!inlineCss) root.style.removeProperty("--chat-bg-image");
    });
  }

  // M4 审计④：状态栏 / 导航栏图标明暗随深色（失败不阻塞外观）；同值不重复 invoke。
  const dark = isDarkNow(cfg);
  if (dark !== lastAppearanceDark) {
    lastAppearanceDark = dark;
    void systemSetAppearance(dark).catch(() => undefined);
  }
}

/* —— M8 双层扩展（06 Demo 插件扩展位规格栏）——
 * 层叠优先级（自低到高）：原版 tokens < 主题包 cssVars < 用户手调（同 cssVars 层，applyTheme 覆盖写）
 * < 按朋友聊天背景 < 自定义 CSS（最高层，独立 style 元素，可一键恢复）。
 * 插件 UI 挂点注册表：Demo 定版 12 slot 全量登记；宿主落点见
 * src/components/PluginSlot.tsx（无插件时 hidden，不占视觉）。
 */
export const PLUGIN_SLOT_IDS = [
  "chat.attach",
  "chat.emoji",
  "message.actions",
  "chat.settings",
  "friend.detail",
  "moments.compose",
  "mine.entries",
  "settings.plugins",
  "tabbar.slot",
  "topbar.slot",
  "market.theme-packs",
  "market.prompt-packs",
] as const;

export type PluginSlotId = (typeof PLUGIN_SLOT_IDS)[number];

const CUSTOM_CSS_STYLE_ID = "xuyu-custom-css";
export const CUSTOM_CSS_SETTING_KEY = "theme.customCss";

/** 自定义 CSS 上限（字符数）。 */
export const CUSTOM_CSS_MAX_CHARS = 32768;

/**
 * 自定义 CSS 净化（注入前校验，拒绝即整段不注入）：
 * - 上限 32768 字符；
 * - 拒绝 @import、url( 外链（http/https// 开头与 data: 均拒）、
 *   expression(、javascript:、-moz-binding、</style。
 * 检测先剥 CSS 注释并去空白/引号做归一化，防注释与空白绕过；
 * 返回的 css 为原文（校验通过时不改写用户样式）。
 */
export function sanitizeCustomCss(css: string): { ok: boolean; css: string; error?: string } {
  if (css.length > CUSTOM_CSS_MAX_CHARS) {
    return { ok: false, css: "", error: `自定义 CSS 超过上限 ${CUSTOM_CSS_MAX_CHARS} 字符（当前 ${css.length}），请精简后重试。` };
  }
  const probe = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    // 解 CSS 转义（\75rl 等）防绕过关键字检测
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/[\s"']/g, "")
    .toLowerCase();
  const banned: Array<[string, string]> = [
    ["@import", "@import"],
    ["url(http", "url() 外链"],
    ["url(https", "url() 外链"],
    ["url(//", "url() 外链"],
    ["url(data:", "url() data: 内嵌"],
    ["expression(", "expression()"],
    ["javascript:", "javascript:"],
    ["-moz-binding", "-moz-binding"],
    ["</style", "</style"],
  ];
  for (const [needle, label] of banned) {
    if (probe.includes(needle)) {
      return { ok: false, css: "", error: `自定义 CSS 包含不允许的内容：${label}，已拒绝保存。` };
    }
  }
  return { ok: true, css };
}

/** M9⑫：选择器前缀隔离——所有规则限定在 #root 应用根内（:root/html/body 映射到根），
 *  防自定义 CSS 越权影响应用之外；@media/@supports 递归处理，@keyframes 等整块保留。
 */
export function scopeCustomCss(css: string): string {
  const PREFIX = "#root";
  const scopeSelector = (sel: string): string =>
    sel
      .split(",")
      .map((s) => {
        const t = s.trim();
        if (!t) return t;
        if (t === ":root" || t === "html" || t === "body" || t === "html body") return PREFIX;
        return `${PREFIX} ${t}`;
      })
      .join(", ");
  const scopeBlock = (text: string): string => {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const braceStart = text.indexOf("{", i);
      if (braceStart < 0) {
        out += text.slice(i);
        break;
      }
      const selector = text.slice(i, braceStart).trim();
      let depth = 1;
      let j = braceStart + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const body = text.slice(braceStart + 1, j - 1);
      if (selector.startsWith("@media") || selector.startsWith("@supports")) {
        out += `${selector} {${scopeBlock(body)}}`;
      } else if (selector.startsWith("@")) {
        out += `${selector} {${body}}`;
      } else if (selector) {
        out += `${scopeSelector(selector)} {${body}}`;
      }
      i = j;
    }
    return out;
  };
  return scopeBlock(css);
}

/** 应用自定义 CSS 层（最高优先级；来自 P10 外观页文本域，经后端 settingGet 传入）。
 *  先净化：校验拒绝时不注入且保留旧层（异常回滚），仅 console.warn。 */
export function applyCustomCss(css: string | null | undefined): void {
  let el = document.getElementById(CUSTOM_CSS_STYLE_ID) as HTMLStyleElement | null;
  if (!css || !css.trim()) {
    el?.remove();
    return;
  }
  const checked = sanitizeCustomCss(css);
  if (!checked.ok) {
    console.warn("[theme] 自定义 CSS 校验未通过，保留旧层不注入：", checked.error);
    return;
  }
  const prev = el?.textContent ?? null;
  try {
    if (!el) {
      el = document.createElement("style");
      el.id = CUSTOM_CSS_STYLE_ID;
      document.head.appendChild(el);
    }
    // M9⑫：注入前做选择器前缀隔离（限定 #root 内）
    el.textContent = scopeCustomCss(checked.css);
  } catch (err) {
    // 异常回滚：恢复旧层内容（无旧层则移除新元素）
    console.warn("[theme] 自定义 CSS 注入异常，已回滚旧层：", err);
    if (el) {
      if (prev === null) el.remove();
      else el.textContent = prev;
    }
  }
}

/** 一键恢复：清自定义 CSS 层（主题包/手调层由 resetTheme 负责）。 */
export function resetCustomCss(): void {
  document.getElementById(CUSTOM_CSS_STYLE_ID)?.remove();
}

/** 每位朋友单独的聊天背景（P06 聊天背景行与此同源，M3 审计⑫）。
 *  返回原始值（bgfile:<path> 或旧 data URL）；渲染用 chatBgCss() 转 URL。 */
export function chatBgFor(friendId: string | null | undefined): string | null {
  const global = loadTheme().chatBg;
  if (!friendId) return global;
  try {
    return localStorage.getItem(CHAT_BG_PREFIX + friendId) || global;
  } catch {
    return global;
  }
}

/** 背景原始值转 CSS url()（同步版，仅内联值；文件引用用 chatBgCssAsync）。 */
export function chatBgCss(friendId: string | null | undefined): string | null {
  return bgToCss(chatBgFor(friendId));
}

/** 背景原始值转 CSS url()（异步版：bgfile: 经 data URL 回读，P1-29）。 */
export async function chatBgCssAsync(friendId: string | null | undefined): Promise<string | null> {
  return bgToCssAsync(chatBgFor(friendId));
}

/** 该朋友是否单独设置了背景（不含跟随全局的回退）。 */
export function hasOwnChatBg(friendId: string | null | undefined): boolean {
  if (!friendId) return !!loadTheme().chatBg;
  try {
    return !!localStorage.getItem(CHAT_BG_PREFIX + friendId);
  } catch {
    return false;
  }
}

export async function setChatBgFor(friendId: string | null, file: File | null): Promise<void> {
  const key = friendId ? CHAT_BG_PREFIX + friendId : KEY_BG_GLOBAL();
  if (!file) {
    // M4 审计⑤：单朋友背景清除——删文件 + 清键 + 立即刷新（调用方重渲染）。
    try {
      localStorage.removeItem(key);
    } catch {
      // 忽略
    }
    await themeBgRemove(friendId).catch(() => undefined);
    if (!friendId) saveTheme({ ...loadTheme(), chatBg: null });
    notifyChatBgChanged();
    return;
  }
  const { full } = await compressImage(file);
  if (!full) {
    throw new Error("图片读取失败，请换一张图");
  }
  // M4 审计④：localStorage 存 data URL 超限会静默失败——改为落文件存路径。
  const path = await themeBgSave(friendId, full);
  const raw = `bgfile:${path}`;
  if (friendId) {
    try {
      localStorage.setItem(key, raw);
    } catch {
      // 极端情况：localStorage 满，背景仍已落文件，仅本次不记键
    }
  } else {
    saveTheme({ ...loadTheme(), chatBg: raw });
  }
  notifyChatBgChanged();
}

function KEY_BG_GLOBAL(): string {
  return CHAT_BG_PREFIX + "__global__"; // 仅占位，全局背景存 ThemeConfig.chatBg
}

export function resetTheme(): ThemeConfig {
  saveTheme({ ...DEFAULT_THEME });
  return DEFAULT_THEME;
}

/* —— 主题包对账自愈（1.0.24 两插件链路审计）——
 * cssVars 是主题包变量的本地快照（localStorage + settings 镜像 + 备份），
 * 与后端插件登记（plugins 表 enabled/kind）可能不一致：卸载/停用走别的
 * 路径、备份恢复无插件文件、包更新后变量变化、packVars 损坏/丢失、
 * 变体被新版移除等，都会留下幽灵主题或装了不应用。旧对账只在插件中心
 * 挂载时补加缺失的已启用包，不删幽灵、不刷新已在 order 的包。
 * 现在：启动（App）与插件中心刷新都跑 reconcileThemePacks，以后端登记
 * 为准重建 order/packVars/cssVars；列表读取失败时不动现状（防误清）。 */
const PACK_VARS_PREFIX = "xuyu.theme.packVars.";
const PACK_ORDER_KEY = "xuyu.theme.packOrder";
const PACK_KEY = "xuyu.theme.packId";
export const packVariantKey = (id: string) => "xuyu.theme.variant." + id;

export function packOrder(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PACK_ORDER_KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return [...new Set(v.filter((x): x is string => typeof x === "string"))];
  } catch {
    return [];
  }
}

export function storedPackVars(id: string): Record<string, string> | null {
  try {
    const v = JSON.parse(localStorage.getItem(PACK_VARS_PREFIX + id) || "null");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 合并口径（纯函数，可测）：用户手调变量（当前 cssVars 中与旧包合并值
 *  不同的键，如外观页气泡色）保留且优先级高于主题包；旧包键随包移除，
 *  不残留。旧实现 sync 直接 cssVars=包合并，启停主题会清掉手调气泡色。 */
/** 外观页手调写入的变量键（气泡样式三档 + 强调色联动，AppearancePage 全集）。
 *  无溯源（旧备份恢复、packVars 丢失）时只有这些键可认定为手调；
 *  其余 cssVars 键无对应已装/已启用包即视为包变量残留清除——
 *  旧口径把全部 cssVars 当手调，恢复到无插件环境留下 61 键幽灵主题且无入口可关。 */
export const HAND_TUNED_KEYS: ReadonlySet<string> = new Set([
  "--bubble-self", "--bubble-other", "--bubble-me", "--bubble-them",
  "--bubble-border-width", "--bubble-border-color", "--bubble-self-text",
]);

/** 从当前 cssVars 解析手调子集（纯函数，可测）：
 *  - 与旧包合并值不同的键 = 用户显式覆盖（任意键）；
 *  - 手调键白名单内且旧包没有的键 = 外观页手调；
 *  - cssUserVars 溯源登记过的键取当前 cssVars 值（恢复后覆盖不丢，
 *    用户已删的键不复活）；
 *  - 其余键无溯源不认定手调（幽灵包变量，清除；包仍启用时由
 *    nextPackMerged 重新写入，不受影响）。
 *  --bubble-bg-image 是引擎变体注入专用，永不算手调。 */
export function resolveUserVars(
  current: Record<string, string> | undefined,
  prevPackMerged: Record<string, string>,
  recordedUserVars?: Record<string, string>,
): Record<string, string> {
  const userVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(current ?? {})) {
    if (k === "--bubble-bg-image") continue;
    if (k in prevPackMerged) {
      if (prevPackMerged[k] !== v) userVars[k] = v;
    } else if (HAND_TUNED_KEYS.has(k)) {
      userVars[k] = v;
    }
  }
  for (const k of Object.keys(recordedUserVars ?? {})) {
    if (k === "--bubble-bg-image") continue;
    const v = current?.[k];
    if (typeof v === "string") userVars[k] = v;
  }
  return userVars;
}

export function mergePackVars(
  current: Record<string, string> | undefined,
  prevPackMerged: Record<string, string>,
  nextPackMerged: Record<string, string>,
  recordedUserVars?: Record<string, string>,
): Record<string, string> {
  return { ...nextPackMerged, ...resolveUserVars(current, prevPackMerged, recordedUserVars) };
}

/** 同名变量冲突（纯函数，可测）：多个已启用包都声明且值不同时，
 *  packOrder 靠后者赢。返回每键赢家与被覆盖的包，供插件中心明示，
 *  不再让用户猜「为什么圆角不是玻璃的」。手调变量优先级高于全部包。 */
export interface PackVarConflict {
  key: string;
  winnerId: string;
  loserIds: string[];
}
export function computePackConflicts(
  order: string[],
  varsById: Record<string, Record<string, string> | null | undefined>,
): PackVarConflict[] {
  const byKey = new Map<string, Array<{ id: string; value: string }>>();
  for (const id of order) {
    for (const [k, v] of Object.entries(varsById[id] ?? {})) {
      const arr = byKey.get(k) ?? [];
      arr.push({ id, value: v });
      byKey.set(k, arr);
    }
  }
  const out: PackVarConflict[] = [];
  for (const [key, arr] of byKey) {
    if (arr.length < 2) continue;
    const winner = arr[arr.length - 1];
    const losers = arr.slice(0, -1).filter((x) => x.value !== winner.value);
    if (losers.length) out.push({ key, winnerId: winner.id, loserIds: losers.map((x) => x.id) });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** 已启用主题包当前冲突（读运行时 order + packVars 快照）。 */
export function currentPackConflicts(): PackVarConflict[] {
  const order = packOrder();
  const varsById: Record<string, Record<string, string> | null> = {};
  for (const id of order) varsById[id] = storedPackVars(id);
  return computePackConflicts(order, varsById);
}

function prevPackMerged(ids: string[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const id of ids) Object.assign(merged, storedPackVars(id) ?? {});
  return merged;
}

async function fetchPackVars(id: string): Promise<Record<string, string>> {
  const variant = localStorage.getItem(packVariantKey(id)) || undefined;
  try {
    return await pluginApi.themeVariables(id, variant);
  } catch (e) {
    // 变体被新版移除/选择残留：清选择后按首个变体重试自愈，
    // 不让一个坏 variant 卡死整个主题应用。签名校验失败不重试：
    // 那是落盘篡改，清变体选择也救不回来，须走重装修复。
    if (!variant || isSignatureFailure(e)) throw e;
    try { localStorage.removeItem(packVariantKey(id)); } catch { /* 忽略 */ }
    return pluginApi.themeVariables(id, undefined);
  }
}

/** 签名校验失败判定（桥层 guard_asset / 引擎 theme_variables 同文案）。 */
export function isSignatureFailure(e: unknown): boolean {
  return String(e).includes("签名校验失败");
}

/** 最近一次对账的用户可见提示（取变量失败用旧快照、签名失败停用变量等）。
 *  旧口径静默兜底：包文件损坏/更新后变量变化被旧快照掩盖，用户无从知晓。
 *  插件中心挂载/刷新时读取并 toast；同时广播事件供在场页面即时提示。 */
let lastReconcileNotices: string[] = [];
export function themePackNotices(): string[] {
  return [...lastReconcileNotices];
}
function publishNotices(notices: string[]): void {
  lastReconcileNotices = notices;
  if (!notices.length) return;
  try {
    window.dispatchEvent(new CustomEvent("xuyu-theme-pack-notice", { detail: notices }));
  } catch { /* 非浏览器环境忽略 */ }
}

let reconcileChain: Promise<void> = Promise.resolve();

/** 全量对账：已启用主题包为准。返回是否成功拿到后端登记。 */
export function reconcileThemePacks(): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    let list;
    try {
      list = await pluginApi.list();
    } catch {
      return false; // 读不到登记不动现状，防瞬时失败误清主题
    }
    const installedIds = new Set(list.map((p) => p.id));
    const enabledThemes = list.filter((p) => p.kind === "theme" && p.enabled);
    const enabledIds = new Set(enabledThemes.map((p) => p.id));
    const oldOrder = packOrder();
    // order 丢失/损坏时 packVars 残留也要算进旧合并，否则幽灵变量被当手调保留
    const storedIds = new Set(oldOrder);
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(PACK_VARS_PREFIX)) storedIds.add(k.slice(PACK_VARS_PREFIX.length));
      }
    } catch { /* 忽略 */ }
    const prevMerged = prevPackMerged([...storedIds]);
    // 幽灵清理：已卸载包的 packVars/variant 选择不留（重装不复活旧选择）；
    // 仅停用的包保留 variant 选择（用户偏好），只移出 order。
    for (const id of storedIds) {
      if (!installedIds.has(id)) {
        try {
          localStorage.removeItem(PACK_VARS_PREFIX + id);
          localStorage.removeItem(packVariantKey(id));
        } catch { /* 忽略 */ }
      }
    }
    // order 溯源：localStorage 运行时副本优先；恢复/换机后为空时用备份里
    // 的 cfg.packOrder 重建，冲突赢家不因恢复翻转（旧口径按 list 的
    // installed_at DESC 追加，赢家取决于安装时间）。
    const cfgBefore = loadTheme();
    const baseOrder = oldOrder.length ? oldOrder : (cfgBefore.packOrder ?? []);
    const order = baseOrder.filter((id) => enabledIds.has(id));
    for (const p of enabledThemes) {
      if (!order.includes(p.id)) order.push(p.id);
    }
    const byId = new Map(list.map((p) => [p.id, p]));
    const notices: string[] = [];
    const nextMerged: Record<string, string> = {};
    for (const id of order) {
      const info = byId.get(id);
      const name = info?.name || id;
      // 落盘篡改（带签名但验不过）：变量一律不应用、旧快照一并清，
      // 不让被改过的包借快照继续生效；未签名包是用户手动装的，
      // 受限运行但主题变量照常（重装修复签名后自动恢复 official）。
      const signed = typeof info?.signature === "string" && info.signature.length > 0;
      if (signed && info?.verified === false) {
        try { localStorage.removeItem(PACK_VARS_PREFIX + id); } catch { /* 忽略 */ }
        notices.push(`「${name}」签名校验失败（文件可能被改动），已停用它的主题变量，请在插件中心重装修复。`);
        continue;
      }
      try {
        const vars = await fetchPackVars(id);
        try { localStorage.setItem(PACK_VARS_PREFIX + id, JSON.stringify(vars)); } catch { /* 满则本次不记 */ }
        Object.assign(nextMerged, vars);
      } catch (e) {
        if (isSignatureFailure(e)) {
          try { localStorage.removeItem(PACK_VARS_PREFIX + id); } catch { /* 忽略 */ }
          notices.push(`「${name}」签名校验失败（文件可能被改动），已停用它的主题变量，请在插件中心重装修复。`);
        } else {
          // 单包变量读失败（文件损坏/守卫拒绝）：旧快照兜底不拖垮其他包，
          // 但必须明示——静默兜底会掩盖包损坏与更新后的变量变化。
          const snapshot = storedPackVars(id);
          Object.assign(nextMerged, snapshot ?? {});
          notices.push(snapshot
            ? `「${name}」主题变量读取失败，暂用上次的样式快照；若持续如此，请重装该插件。`
            : `「${name}」主题变量读取失败，本次未应用它的样式；请重装该插件。`);
        }
      }
    }
    publishNotices(notices);
    try {
      localStorage.setItem(PACK_ORDER_KEY, JSON.stringify(order));
      const last = order[order.length - 1];
      if (last) localStorage.setItem(PACK_KEY, last);
      else localStorage.removeItem(PACK_KEY);
    } catch { /* 忽略 */ }
    const cfg = loadTheme();
    const userVars = resolveUserVars(cfg.cssVars, prevMerged, cfg.cssUserVars);
    const merged = { ...nextMerged, ...userVars };
    // 溯源与 order 写回主题配置（随镜像进 settings/备份）：下次恢复时
    // 手调不丢、幽灵不生、冲突赢家不翻转。任一变化都落盘。
    if (JSON.stringify(cfg.cssVars ?? {}) !== JSON.stringify(merged)
      || JSON.stringify(cfg.cssUserVars ?? {}) !== JSON.stringify(userVars)
      || JSON.stringify(cfg.packOrder ?? []) !== JSON.stringify(order)) {
      cfg.cssVars = merged;
      cfg.cssUserVars = userVars;
      cfg.packOrder = order;
      saveTheme(cfg);
    } else {
      applyTheme(cfg);
    }
    return true;
  };
  // 串行化：启动对账与插件中心刷新/启停并发时不互相覆盖 order/cssVars
  const p = reconcileChain.then(run, run);
  reconcileChain = p.then(() => undefined, () => undefined);
  return p;
}

/** 单包启停同步（插件中心开关/安装/卸载/变体切换共用）：
 *  先更新 order/packVars，再走全量对账重建 cssVars（口径唯一）。 */
export async function syncThemePack(_id: string, _enabled: boolean): Promise<void> {
  // 调用方须先落后端状态（install/setEnabled/uninstall），对账以后端为准；
  // 不预改 order，否则 prevMerged 缺该包键、其变量会被误判手调而残留。
  const ok = await reconcileThemePacks();
  if (!ok) throw new Error("主题同步失败：读不到插件登记");
}
