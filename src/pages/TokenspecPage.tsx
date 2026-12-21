/**
 * 设计规格页（M8 新增 · Demo 第 18 屏 tokenspec）。
 * 只读展示：设计 Token 总表、间距/字号/圆角刻度、层叠优先级、插件扩展挂点、安全界限。
 * 数据全部来自 tokens.css / theme.ts 常量，零后端调用。
 */
import type { ReactElement } from "react";
import { PageHeader } from "../components/ShellParts";
import { PLUGIN_SLOT_IDS } from "../lib/theme";
import { goBack } from "../lib/router";

const COLOR_ROWS: Array<[string, string, string]> = [
  ["--bg", "页面底色", "var(--bg)"],
  ["--surface", "卡片表面", "var(--surface)"],
  ["--surface-2", "次级表面（搜索/分段槽）", "var(--surface-2)"],
  ["--text", "主文本", "var(--text)"],
  ["--text-2", "次级文本", "var(--text-2)"],
  ["--text-3", "三级文本", "var(--text-3)"],
  ["--accent", "品牌强调色", "var(--accent)"],
  ["--accent-2", "辅助强调色", "var(--accent-2)"],
  ["--ok", "清醒/成功", "var(--ok)"],
  ["--idle", "休息/未激活", "var(--idle)"],
  ["--warning", "提醒（Token 70%）", "var(--warning)"],
  ["--danger", "危险（Token 90%/删除）", "var(--danger)"],
  ["--bubble-me", "我的气泡", "var(--bubble-me)"],
  ["--bubble-them", "对方气泡", "var(--bubble-them)"],
];

const SPACE_ROWS = ["--space-1", "--space-2", "--space-3", "--space-4", "--space-5", "--space-6", "--space-8"];
const FONT_ROWS = ["--font-2xs", "--font-xs", "--font-sm", "--font-base", "--font-md", "--font-lg", "--font-xl", "--font-title"];
const RADIUS_ROWS: Array<[string, string]> = [
  ["--radius-xs", "8px"],
  ["--radius-sm", "12px"],
  ["--radius-md", "16px"],
  ["--radius-lg", "20px"],
  ["--radius-xl", "24px"],
  ["--radius-2xl", "28px"],
];

const LAYERS = ["原版 tokens", "主题包 cssVars", "用户手调", "按朋友背景", "自定义 CSS"];

export function TokenspecPage(): ReactElement {
  return (
    <section className="secondary-page" data-testid="page-tokenspec" aria-label="设计规格">
      <PageHeader title="设计规格" onBack={() => goBack("me")} testId="tokenspec-header" />
      <div className="page-scroll" data-testid="tokenspec-scroll">
        <h3 className="section-title">色彩 Token（亮色基准 · 暗色见 tokens.css 深色块）</h3>
        <div className="card">
          {COLOR_ROWS.map(([name, use, val]) => (
            <div className="spec-row" key={name}>
              <span className="spec-row__swatch" style={{ background: val }} aria-hidden="true" />
              <span className="spec-row__name">{name}</span>
              <span className="spec-row__use">{use}</span>
            </div>
          ))}
        </div>

        <h3 className="section-title">间距刻度（4/8 网格）</h3>
        <div className="card">
          {SPACE_ROWS.map((v) => (
            <div className="spec-row" key={v}>
              <span
                className="spec-row__swatch spec-row__swatch--bar"
                style={{ width: `calc(var(${v}) * 2)` }}
                aria-hidden="true"
              />
              <span className="spec-row__name">{v}</span>
            </div>
          ))}
        </div>

        <h3 className="section-title">字号刻度</h3>
        <div className="card">
          {FONT_ROWS.map((v) => (
            <div className="spec-row" key={v}>
              <span className="spec-row__font" style={{ fontSize: `var(${v})` }}>
                絮语
              </span>
              <span className="spec-row__name">{v}</span>
            </div>
          ))}
        </div>

        <h3 className="section-title">圆角刻度</h3>
        <div className="card">
          {RADIUS_ROWS.map(([v, base]) => (
            <div className="spec-row" key={v}>
              <span
                className="spec-row__swatch"
                style={{ width: 24, height: 24, borderRadius: `var(${v})` }}
                aria-hidden="true"
              />
              <span className="spec-row__name">{v}</span>
              <span className="spec-row__use">{base}</span>
            </div>
          ))}
        </div>

        <h3 className="section-title">外观层叠优先级（低 → 高）</h3>
        <div className="layer-bar" data-testid="tokenspec-layer-bar">
          {LAYERS.map((l, i) => (
            <span className="layer-bar__cell" key={l} data-level={i}>
              {l}
            </span>
          ))}
        </div>
        <p className="placeholder-note">层叠实现：tokens.css → applyTheme cssVars → 按朋友聊天背景 → applyCustomCss（最高层，可一键恢复）。</p>

        <h3 className="section-title">插件扩展挂点（12 slot 中已有宿主的 5 个）</h3>
        <div className="card">
          {PLUGIN_SLOT_IDS.map((s) => (
            <div className="spec-row" key={s}>
              <span className="spec-row__name">{s}</span>
              <span className="spec-row__use">已留位</span>
            </div>
          ))}
        </div>

        <h3 className="section-title">安全界限（规格栏原文）</h3>
        <ul className="usage-list" data-testid="tokenspec-safety">
          <li>任何插件与主题不得绕过本地数据层，不得上传聊天/记忆/人设。</li>
          <li>API Key 只在 Rust 层 Keystore 取用，前端与插件永远拿不到明文。</li>
          <li>自定义 CSS 只作用于展示层，禁止 position:fixed 全屏遮罩劫持输入。</li>
          <li>插件无代码声明式：清单声明能力，运行时无任意 JS 执行。</li>
        </ul>
      </div>
    </section>
  );
}

export default TokenspecPage;
