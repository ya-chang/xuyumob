// P10 主题外观引擎（M3）：全部外观参数走设计变量（tokens.css），即时生效、持久化、可一键还原。
// 深色三档：跟随系统 / 浅色 / 深色（data-theme）；强调色、圆滑、字号、聊天背景、气泡样式。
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

/** 全局应用主题：只写变量，不写死视觉常量（02 P10 固定规则）。 */
export function applyTheme(cfg: ThemeConfig): void {
  const root = document.documentElement;
  root.dataset.theme = cfg.dark;
  root.style.setProperty("--color-accent", cfg.accent);
  root.style.setProperty("--color-accent-soft", hexToRgba(cfg.accent, 0.12));

  // P11 主题包变量叠加（五段白名单已校验；后应用覆盖用户手调，停用即移除）
  for (const [k, v] of Object.entries(cfg.cssVars ?? {})) {
    root.style.setProperty(k, v);
  }

  // 圆滑程度：smooth=0 直角倾向，50 为默认，100 最圆滑；全局圆角变量同比缩放。
  const f = 0.35 + (cfg.smooth / 100) * 1.3;
  root.style.setProperty("--radius-xs", `${Math.round(6 * f)}px`);
  root.style.setProperty("--radius-sm", `${Math.round(10 * f)}px`);
  root.style.setProperty("--radius-md", `${Math.round(14 * f)}px`);
  root.style.setProperty("--radius-lg", `${Math.round(20 * f)}px`);
  root.style.setProperty("--radius-smooth", `${Math.round(14 * f)}px`);
  root.style.setProperty("--radius-tabbar", `${Math.round(Math.min(24, 14 * f))}px`);

  // 字号：在系统字体缩放之上按百分比叠加（应用内相对缩放）。
  const s = Math.min(130, Math.max(85, cfg.fontScale)) / 100;
  for (const [k, base] of Object.entries(BASE_FONTS)) {
    root.style.setProperty("--font-size-" + k.slice(2), `${Math.round(base * s)}px`);
    root.style.setProperty(k, `${Math.round(base * s)}px`);
  }

  // 聊天背景（全局）：由 ChatPage 按 friends 覆盖优先级取用。
  if (cfg.chatBg) {
    root.style.setProperty("--chat-bg-image", `url(${cfg.chatBg})`);
  } else {
    root.style.removeProperty("--chat-bg-image");
  }
}

/** 每位朋友单独的聊天背景（P06 聊天背景行与此同源，M3 审计⑫）。 */
export function chatBgFor(friendId: string | null | undefined): string | null {
  const global = loadTheme().chatBg;
  if (!friendId) return global;
  try {
    return localStorage.getItem(CHAT_BG_PREFIX + friendId) || global;
  } catch {
    return global;
  }
}

export async function setChatBgFor(friendId: string | null, file: File | null): Promise<void> {
  const key = friendId ? CHAT_BG_PREFIX + friendId : KEY_BG_GLOBAL();
  if (!file) {
    try {
      localStorage.removeItem(key);
    } catch {
      // 忽略
    }
    if (!friendId) saveTheme({ ...loadTheme(), chatBg: null });
    return;
  }
  const { full } = await compressImage(file);
  if (!full) return;
  if (friendId) {
    try {
      localStorage.setItem(key, full);
    } catch {
      // 忽略
    }
  } else {
    saveTheme({ ...loadTheme(), chatBg: full });
  }
}

function KEY_BG_GLOBAL(): string {
  return CHAT_BG_PREFIX + "__global__"; // 仅占位，全局背景存 ThemeConfig.chatBg
}

export function resetTheme(): ThemeConfig {
  saveTheme({ ...DEFAULT_THEME });
  return DEFAULT_THEME;
}
