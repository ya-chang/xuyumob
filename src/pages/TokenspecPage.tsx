/**
 * 设计规格页（M8 新增 · Demo 第 18 屏 tokenspec）。
 * 只读展示：设计 Token 总表、间距/字号/圆角刻度、层叠优先级、插件扩展挂点、安全界限。
 * 一屏分组折叠（FoldSection），数据来自 tokens.css / theme.ts 常量，零后端调用。
 */
import { useState, type ReactElement } from "react";
import { FoldSection } from "../components/FoldSection";
import { PageHeader } from "../components/ShellParts";
import { Sheet } from "../components/Sheet";
import { Icon } from "../components/Icon";
import { PLUGIN_SLOT_IDS } from "../lib/theme";
import { goBack, navigate } from "../lib/router";

const COLOR_ROWS: Array<[string, string, string]> = [
  ["--bg", "页面底色", "var(--bg)"],
  ["--surface", "卡片表面", "var(--surface)"],
  ["--surface-2", "次级表面（搜索/分段槽）", "var(--surface-2)"],
  ["--ink", "主文本", "var(--ink)"],
  ["--ink-2", "次级文本", "var(--ink-2)"],
  ["--ink-3", "三级文本（白底对比度 ≥4.5）", "var(--ink-3)"],
  ["--accent", "唯一强调色", "var(--accent)"],
  ["--ok", "在线/成功", "var(--ok)"],
  ["--rest", "休息/未激活", "var(--rest)"],
  ["--warn", "提醒（Token 70%）", "var(--warn)"],
  ["--danger", "危险（Token 90%/删除）", "var(--danger)"],
  ["--bubble-self", "我的气泡", "var(--bubble-self)"],
  ["--bubble-other", "对方气泡", "var(--bubble-other)"],
];

const SPACE_ROWS = ["--sp-1", "--sp-2", "--sp-3", "--sp-4", "--sp-5", "--sp-6", "--sp-8"];
const FONT_ROWS = ["--fs-cap", "--fs-sub", "--fs-body", "--fs-title"];
const RADIUS_ROWS: Array<[string, string]> = [
  ["--r-sm", "8px"],
  ["--r-md", "12px"],
  ["--r-lg", "16px"],
  ["--r-sheet", "24px"],
  ["--r-pill", "999px"],
];

const LAYERS = ["原版", "主题包", "用户手调", "按朋友", "自定义 CSS"];

const SAFETY = [
  "声明式、无脚本：插件/主题包/表情包/提示词包禁止 JavaScript、WebAssembly 与可执行文件，含脚本整包拒绝安装。",
  "作用域隔离：外观只走 token 表与 data-* 变体；自定义 CSS 禁止 :root/html/body/裸 *、position:fixed 全屏覆盖与 z-index 抢占。",
  "禁止外链与网络：禁止 @import、url() 外链与远程资源；插件没有任何网络权限，包内资源全部本地文件。",
  "禁止读密钥与未授权数据：API Key 存本机安全区，任何插件都读不到，也永不进入备份包；聊天/记忆/人设默认不可见。",
  "权限声明与授权：安装前逐条明示（读什么、占哪些 slot、作用域），更新扩权必须重新授权，不能静默扩权。",
  "异常自动回滚：校验失败、对比度/触控下限不达标或渲染异常，宿主自动停用并恢复原版，不需手动救火。",
  "包体上限：主题包 ≤20MB、单字体 ≤8MB、自定义 CSS ≤64KB、单张图片 ≤4MB，超限拒绝安装并指出文件。",
  "审核与签名：市场包 sha256 校验不过不安装；本地未签名包明确标注、二次确认后隔离运行。",
  "卸载与备份：卸载删除入口、样式层与插件命名空间数据；备份默认不含插件数据与任何密钥。",
];

export function TokenspecPage({ parentTab }: { parentTab?: "messages" | "contacts" | "moments" | "me" } = {}): ReactElement {
  const [demoLayer, setDemoLayer] = useState<"lock" | "viewer" | null>(null);
  return (
    <section className="secondary-page" data-testid="page-tokenspec" aria-label="设计规格">
      <PageHeader title="设计规格" onBack={() => goBack(parentTab ?? "me")} testId="tokenspec-header" />
      <div className="page-scroll" data-testid="tokenspec-scroll">
        <p className="placeholder-note">
          原版主题 · 极简白底、克制蓝灰强调；触控目标 ≥44px，360/390/412 三档无横滚。
        </p>

        <FoldSection title="色彩 Token" testId="tokenspec-fold-color" defaultOpen>
          <div className="card">
            {COLOR_ROWS.map(([name, use, val]) => (
              <div className="spec-row" key={name}>
                <span className="spec-row__swatch" style={{ background: val }} aria-hidden="true" />
                <span className="spec-row__name">{name}</span>
                <span className="spec-row__use">{use}</span>
              </div>
            ))}
          </div>
        </FoldSection>

        <FoldSection title="间距 / 字号 / 圆角刻度" testId="tokenspec-fold-scale">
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
            {FONT_ROWS.map((v) => (
              <div className="spec-row" key={v}>
                <span className="spec-row__font" style={{ fontSize: `var(${v})` }}>
                  絮语
                </span>
                <span className="spec-row__name">{v}</span>
              </div>
            ))}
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
        </FoldSection>

        <FoldSection title="外观层叠优先级（低 → 高）" testId="tokenspec-fold-layers">
          <div className="layer-bar" data-testid="tokenspec-layer-bar">
            {LAYERS.map((l, i) => (
              <span className="layer-bar__cell" key={l} data-level={i}>
                {l}
              </span>
            ))}
          </div>
          <p className="placeholder-note">
            原版 &lt; 主题包 tokens/变体 &lt; 用户手调 &lt; 按朋友覆盖 &lt; 自定义 CSS；
            停用、卸载、「恢复原版外观」都整表移除该层，立即回原版。
          </p>
        </FoldSection>

        <FoldSection title={`插件扩展挂点（${PLUGIN_SLOT_IDS.length} slot）`} testId="tokenspec-fold-slots">
          <div className="card">
            {PLUGIN_SLOT_IDS.map((s) => (
              <div className="spec-row" key={s}>
                <span className="spec-row__name">{s}</span>
                <span className="spec-row__use">宿主位已留 · 空槽不占位</span>
              </div>
            ))}
          </div>
          <p className="placeholder-note">
            未装/停用/卸载后入口立即消失，不留空洞；插件运行时注入未生效前，启用插件也不会在各处出现入口。
          </p>
        </FoldSection>

        <FoldSection title="全局层与五态（复刻规格）" testId="tokenspec-fold-states" defaultOpen>
          {/* 定版触发钮：应用锁屏 / 图片预览 / 全局搜索 / 首次引导，点按真打开对应全局层 */}
          <div className="form-actions" data-testid="tokenspec-triggers">
            <button type="button" className="ghost-button" data-testid="tokenspec-trigger-lock"
              onClick={() => setDemoLayer("lock")}>应用锁屏</button>
            <button type="button" className="ghost-button" data-testid="tokenspec-trigger-viewer"
              onClick={() => setDemoLayer("viewer")}>图片预览</button>
            <button type="button" className="ghost-button" data-testid="tokenspec-trigger-search"
              onClick={() => navigate("/messages")}>全局搜索</button>
            <button type="button" className="ghost-button" data-testid="tokenspec-trigger-onboarding"
              onClick={() => navigate("/onboarding")}>首次引导</button>
          </div>
          <ul className="usage-list" data-testid="tokenspec-states">
            <li>应用锁屏：密码 / 指纹，离开即锁；锁屏不泄露聊天内容。</li>
            <li>图片预览：全屏查看，支持翻页与保存。</li>
            <li>全局搜索：朋友、消息、动态一处搜。</li>
            <li>首次引导：先建朋友、再绑模型，不跳步。</li>
            <li>空状态：还没有内容时说清下一步做什么，并给一个可点的入口（如「新建第一位朋友」）。</li>
            <li>加载状态：骨架屏占位，不跳版。</li>
            <li>错误状态：说清失败原因、已输入内容保留、给重试入口（如局域网 Ollama 无响应）。</li>
            <li>Toast 轻提示：2.2 秒自动消失，不打断操作。</li>
            <li>抽屉形态标注：菜单/表单类走统一底部 Sheet；附件/表情面板与设置分组为内联展开形态（一屏原则保留），与抽屉互斥、关闭即不可见。</li>
          </ul>
        </FoldSection>

        <FoldSection title="安全界限（插件 / 主题包 / 自定义 CSS）" testId="tokenspec-fold-safety">
          <ul className="usage-list" data-testid="tokenspec-safety">
            {SAFETY.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </FoldSection>
      </div>
      {demoLayer === "lock" ? (
        <Sheet onClose={() => setDemoLayer(null)} testId="tokenspec-lock-preview" title={<>应用锁屏</>}>
          <div className="lock-preview">
            <Icon name="lock" size={28} />
            <p className="lock-preview__title">絮语已锁定</p>
            <p className="lock-preview__hint">验证身份后继续使用 · 锁屏不泄露聊天内容</p>
            <button type="button" className="ghost-button" onClick={() => setDemoLayer(null)}>关闭预览</button>
          </div>
        </Sheet>
      ) : null}
      {demoLayer === "viewer" ? (
        <Sheet onClose={() => setDemoLayer(null)} testId="tokenspec-viewer-preview" title={<>图片预览</>}>
          <div className="lock-preview">
            <Icon name="image" size={28} />
            <p className="lock-preview__hint">全屏查看，支持翻页与保存；聊天/动态点图片即进此层。</p>
            <button type="button" className="ghost-button" onClick={() => setDemoLayer(null)}>关闭预览</button>
          </div>
        </Sheet>
      ) : null}
    </section>
  );
}

export default TokenspecPage;
