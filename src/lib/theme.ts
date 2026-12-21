// P10 主题外观引擎（M3）：全部外观参数走设计变量（tokens.css），即时生效、持久化、可一键还原。
// 深色三档：跟随系统 / 浅色 / 深色（data-theme）；强调色、圆滑、字号、聊天背景、气泡样式。
// M4 审计④：主题包变量停用即移除；聊天背景落文件（data URL 静默失败已根治）；
// 状态栏/导航栏图标明暗随深色。
import { api, systemSetAppearance, themeBgLoad, themeBgRemove, themeBgSave } from "./api";
import { compressImage } from "./image";

export interface ThemeConfig {
  dark: "system" | "light" | "dark";
  accent: string; // 预设色板 hex
  smooth: number; // 0-100 圆滑程度（全局含导航栏/弹窗/输入栏）
  fontScale: number; // 85-130 字号（%）：与系统字号叠加——在系统缩放之上按百分比缩放应用字体
  chatBg: string | null; // 全局聊天背景（压缩后 data URL）
  /** P11 主题包叠加变量（五段白名单，已在 Rust 侧校验）；空对象=未启用主题包 */
  cssVars?: Record<string, string>;
}

export const ACCENT_PRESETS = [
  "#2f6fed", // 絮语蓝（默认）
  "#e5484d", // 珊瑚红
  "#e8833a", // 暖橙
  "#3aa675", // 森绿
  "#8a5cf6", // 梦紫
  "#d24a9c", // 玫粉
  "#2aa5b5", // 湖青
  "#5b6472", // 岩灰
];

export const DEFAULT_THEME: ThemeConfig = {
  dark: "system",
  accent: "#2f6fed",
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
  return readJson<ThemeConfig>(KEY, DEFAULT_THEME);
}

export function saveTheme(cfg: ThemeConfig): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(cfg));
  } catch {
    // 存储满忽略：外观不阻塞主流程
  }
  // M5 修复轮 P1-33：主题进备份——同步镜像到 settings 表（备份导出含 settings，
  // 恢复后由启动回填补齐 localStorage；旧主题只存 localStorage 不进备份）。
  void api.settingSet("xuyu.theme", JSON.stringify(cfg)).catch(() => undefined);
  applyTheme(cfg);
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(47, 111, 237, ${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

const BASE_FONTS: Record<string, number> = {
  "--font-xs": 11,
  "--font-sm": 13,
  "--font-md": 15,
  "--font-lg": 17,
  "--font-title": 22,
};

/** M4 审计④：记录主题包实际写入过的变量，停用/更换时先 removeProperty 旧值，防叠加残留。 */
let appliedPackVars: string[] = [];

/** 背景原始值 → CSS url() 值（同步版：仅处理 data:/http 等内联值）。
 *  bgfile:<key> 为落盘文件引用（M4）；M5 修复轮 P1-29 起改经 chatBgCssAsync
 *  由后端读回 data URL（asset 协议保持禁用，缩小攻击面），同步版不再产出该分支。 */
export function bgToCss(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.startsWith("bgfile:")) return null;
  return `url(${raw})`;
}

/** 背景原始值 → CSS url() 值（异步版：bgfile: 走 data URL 回读）。 */
export async function bgToCssAsync(raw: string | null | undefined): Promise<string | null> {
  if (!raw) return null;
  if (raw.startsWith("bgfile:")) {
    try {
      const v = raw.slice(7);
      const key = (v.split(/[\\/]/).pop() ?? "global").replace(/\.img$/, "") || "global";
      const dataUrl = await themeBgLoad(key === "global" ? null : key);
      return dataUrl ? `url(${dataUrl})` : null;
    } catch {
      return null;
    }
  }
  return `url(${raw})`;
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

/** 全局应用主题：只写变量，不写死视觉常量（02 P10 固定规则）。 */
export function applyTheme(cfg: ThemeConfig): void {
  const root = document.documentElement;
  root.dataset.theme = cfg.dark;
  root.style.setProperty("--color-accent", cfg.accent);
  root.style.setProperty("--color-accent-soft", hexToRgba(cfg.accent, 0.12));

  // P11 主题包变量叠加（五段白名单已校验；后应用覆盖用户手调，停用即移除）
  // M4 审计④：先清上一次主题包写入的变量，防旧包变量残留叠加。
  const nextVars = cfg.cssVars ?? {};
  for (const key of appliedPackVars) {
    if (!(key in nextVars)) root.style.removeProperty(key);
  }
  for (const [k, v] of Object.entries(nextVars)) {
    root.style.setProperty(k, v);
  }
  appliedPackVars = Object.keys(nextVars);

  // 圆滑程度：smooth=0 直角倾向，50 为默认，100 最圆滑；全局圆角变量同比缩放。
  const f = 0.35 + (cfg.smooth / 100) * 1.3;
  root.style.setProperty("--radius-xs", `${Math.round(6 * f)}px`);
  root.style.setProperty("--radius-sm", `${Math.round(10 * f)}px`);
  root.style.setProperty("--radius-md", `${Math.round(14 * f)}px`);
  root.style.setProperty("--radius-lg", `${Math.round(20 * f)}px`);
  root.style.setProperty("--radius-smooth", `${Math.round(14 * f)}px`);
  root.style.setProperty("--radius-tabbar", `${Math.round(Math.min(24, 14 * f))}px`);

  // 字号：在系统字体缩放之上按百分比叠加（应用内相对缩放）。
  // UI 重做轮 M6U-B：字号缩放口径统一——--font-scale 是唯一缩放倍率，
  // tokens 变量与样式表裸 px 字号（calc(Npx * var(--font-scale))）同源缩放；
  // 系统放大（WebView textZoom）在此之上再叠加，互不冲突。
  const s = Math.min(130, Math.max(85, cfg.fontScale)) / 100;
  root.style.setProperty("--font-scale", String(s));
  for (const [k, base] of Object.entries(BASE_FONTS)) {
    root.style.setProperty("--font-size-" + k.slice(2), `${Math.round(base * s)}px`);
    root.style.setProperty(k, `${Math.round(base * s)}px`);
  }

  // 聊天背景（全局）：由 ChatPage 按 friends 覆盖优先级取用。
  // M5 修复轮 P1-29：文件引用走 data URL 回读（asset 协议保持禁用）。
  const inlineCss = bgToCss(cfg.chatBg);
  if (inlineCss) {
    root.style.setProperty("--chat-bg-image", inlineCss);
  } else {
    root.style.removeProperty("--chat-bg-image");
  }
  void bgToCssAsync(cfg.chatBg).then((css) => {
    if (css) root.style.setProperty("--chat-bg-image", css);
    else if (!inlineCss) root.style.removeProperty("--chat-bg-image");
  });

  // M4 审计④：状态栏 / 导航栏图标明暗随深色（失败不阻塞外观）。
  void systemSetAppearance(isDarkNow(cfg)).catch(() => undefined);
}

/* —— M8 双层扩展（06 Demo 插件扩展位规格栏）——
 * 层叠优先级（自低到高）：原版 tokens < 主题包 cssVars < 用户手调（同 cssVars 层，applyTheme 覆盖写）
 * < 按朋友聊天背景 < 自定义 CSS（最高层，独立 style 元素，可一键恢复）。
 * 插件 UI 挂点注册表：Demo 12 slot 中前端存在真实宿主的 5 个先落点，其余 7 个留 M9（诚实标注）。
 */
export const PLUGIN_SLOT_IDS = [
  "topbar-actions",
  "chat-ctxbar-extra",
  "chat-composer-tools",
  "chat-emoji-tabs",
  "me-entry-grid",
] as const;

export type PluginSlotId = (typeof PLUGIN_SLOT_IDS)[number];

const CUSTOM_CSS_STYLE_ID = "xuyu-custom-css";
export const CUSTOM_CSS_SETTING_KEY = "theme.customCss";

/** 应用自定义 CSS 层（最高优先级；来自 P10 外观页文本域，经后端 settingGet 传入）。 */
export function applyCustomCss(css: string | null | undefined): void {
  let el = document.getElementById(CUSTOM_CSS_STYLE_ID) as HTMLStyleElement | null;
  if (!css || !css.trim()) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = CUSTOM_CSS_STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = css;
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
