// P10 主题外观（M3，K1A–K7A 全 A）：深色三档 / 强调色 / 圆滑程度 / 字号 / 聊天背景（全局+单朋友）/
// 气泡样式 / 主题包入口。全部参数走设计变量、即时生效、持久化、恢复默认一键还原；外观调整零 Token。
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, type FriendListItem } from "../lib/api";
import { goBack, navigate, type TabKey } from "../lib/router";
import {
  ACCENT_PRESETS,
  applyCustomCss,
  applyTheme,
  CUSTOM_CSS_SETTING_KEY,
  hasOwnChatBg,
  loadTheme,
  resetTheme,
  sanitizeCustomCss,
  saveTheme,
  setChatBgFor,
  type ThemeConfig,
} from "../lib/theme";
import { navHint } from "../lib/nav-hint";
import { displayName } from "../lib/display";
import { Avatar } from "./TabPages";

/** 页面层补充净化（Demo 安全界限）：拒绝全局选择器与全屏覆盖类写法，
 *  与 theme.ts sanitizeCustomCss 叠加；任一不过整段不保存、不注入。 */
export function customCssScopeError(css: string): string | null {
  const probe = css.replace(/\/\*[\s\S]*?\*\//g, "").toLowerCase();
  const banned: Array<[RegExp, string]> = [
    [/(^|[\s,{}>])(:root|html|body)(?=[\s,{:.#[]|$)/, ":root/html/body 全局选择器"],
    [/(^|[\s,{}>])\*(?=[\s,{:.#[]|$)/, "裸 * 选择器"],
    [/@(import|font-face|keyframes)/, "@import/@font-face/@keyframes"],
    [/position\s*:\s*(fixed|sticky)/, "position:fixed/sticky 全屏覆盖"],
    [/z-index\s*:/, "z-index 抢占"],
    [/url\s*\(/, "url() 外链/内嵌"],
  ];
  for (const [re, label] of banned) {
    if (re.test(probe)) return `自定义 CSS 包含不允许的内容：${label}，已拒绝保存。`;
  }
  return null;
}

/** 定版 Demo 背景色块（纯白/雾蓝/纸色/青瓷）：渐变以 SVG data URL 存入全局 chatBg，
 *  与选图背景同源消费（ChatPage bgToCss url()）；纯白即清除全局背景。 */
const BG_SWATCHES: Array<{ id: string; label: string; css: string; from: string; to: string }> = [
  { id: "white", label: "纯白", css: "var(--bg)", from: "#ffffff", to: "#ffffff" },
  { id: "mist", label: "雾蓝", css: "linear-gradient(160deg,#eef2f7,#dde7f0)", from: "#eef2f7", to: "#dde7f0" },
  { id: "paper", label: "纸色", css: "linear-gradient(160deg,#f6f1e7,#ece1cf)", from: "#f6f1e7", to: "#ece1cf" },
  { id: "celadon", label: "青瓷", css: "linear-gradient(160deg,#e9f0ea,#d5e2d8)", from: "#e9f0ea", to: "#d5e2d8" },
];

function bgSwatchValue(sw: (typeof BG_SWATCHES)[number]): string | null {
  if (sw.id === "white") return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><defs><linearGradient id="g" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="${sw.from}"/><stop offset="1" stop-color="${sw.to}"/></linearGradient></defs><rect width="400" height="800" fill="url(#g)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function AppearancePage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [cfg, setCfg] = useState<ThemeConfig>(loadTheme);
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [bgFriendId, setBgFriendId] = useState<string | null>(null);
  const [bgError, setBgError] = useState<string | null>(null);
  // UI 重做轮 M6U-B：一屏分段（样式 / 聊天背景 / 气泡与主题包），预览常驻置顶
  const [seg, setSeg] = useState<"style" | "bg" | "bubble">("style");
  // M8 双层扩展：自定义 CSS 文本域状态（气泡分段页内编辑）
  const [customCss, setCustomCss] = useState("");
  const [customCssError, setCustomCssError] = useState<string | null>(null);
  useEffect(() => {
    void api.settingGet("theme.customCss").then((css) => setCustomCss(css ?? "")).catch(() => undefined);
  }, []);
  const globalBgRef = useRef<HTMLInputElement>(null);
  const friendBgRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    applyTheme(cfg);
  }, [cfg]);

  useEffect(() => {
    void api.friendList().then(setFriends).catch(() => undefined);
    // P06「聊天背景」行直达本页时，定位到该朋友的单独背景设置（M3 审计⑫）
    const hint = navHint.appearanceFriend;
    if (hint) {
      delete navHint.appearanceFriend;
      setBgFriendId(hint);
      setSeg("bg");
    }
  }, []);

  const update = (patch: Partial<ThemeConfig>) => {
    setCfg((c) => {
      const next = { ...c, ...patch };
      saveTheme(next);
      return next;
    });
  };

  return (
    <section className="secondary-page" data-testid="secondary-P10" data-page-id="P10">
      <PageHeader
        title="主题外观"
        onBack={() => goBack(parentTab ?? "me")}
        testId="secondary-header-P10"
        right={
          <button
            type="button"
            className="ghost-button ghost-button--sm"
            data-testid="p10-reset"
            onClick={async () => {
              setCfg(resetTheme());
              setCustomCss("");
              setCustomCssError(null);
              applyCustomCss(null);
              await api.settingSet(CUSTOM_CSS_SETTING_KEY, "").catch(() =>
                setCustomCssError("外观已恢复，但自定义 CSS 清除保存失败，重启后可能恢复，请重试"),
              );
            }}
          >
            恢复原版外观
          </button>
        }
      />
      <div className="page-scroll" data-testid="secondary-scroll-P10">
        {/* 实时预览区：迷你聊天 + 导航栏，调整立刻变 */}
        <div className="theme-preview" data-testid="p10-preview">
          <div className="theme-preview__chat">
            <div className="theme-preview__bubble theme-preview__bubble--friend">今天过得怎么样？</div>
            <div className="theme-preview__bubble theme-preview__bubble--mine">还不错，去走了走～</div>
          </div>
          <div className="theme-preview__tabbar">
            {["消息", "通讯录", "动态", "我的"].map((t, i) => (
              <span key={t} className={`theme-preview__tab ${i === 0 ? "is-active" : ""}`}>
                {t}
              </span>
            ))}
          </div>
        </div>

        {bgError ? (
          <p className="form-error" data-testid="p10-chatbg-error">
            {bgError}
          </p>
        ) : null}

        {/* UI 重做轮 M6U-B：一屏分段（样式 / 聊天背景 / 气泡与主题包） */}
        <div className="segmented" data-testid="p10-tabs">
          {(
            [
              ["style", "样式"],
              ["bg", "聊天背景"],
              ["bubble", "气泡与主题包"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              className={`segmented__item ${seg === v ? "is-active" : ""}`}
              data-testid={`p10-tab-${v}`}
              aria-pressed={seg === v}
              onClick={() => setSeg(v)}
            >
              {label}
            </button>
          ))}
        </div>

        {seg === "style" ? (
          <>
        <h3 className="section-title">深色模式</h3>
        <div className="segmented" role="radiogroup" aria-label="深色模式" data-testid="p10-dark">
          {(
            [
              ["system", "跟随系统"],
              ["light", "浅色"],
              ["dark", "深色"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={cfg.dark === v}
              className={`segmented__item ${cfg.dark === v ? "is-active" : ""}`}
              data-testid={`p10-dark-${v}`}
              onClick={() => update({ dark: v })}
            >
              {label}
            </button>
          ))}
        </div>

        <h3 className="section-title">强调色</h3>
        <div className="accent-swatches" data-testid="p10-accent">
          {ACCENT_PRESETS.map((hex) => (
            <button
              key={hex}
              type="button"
              aria-label={`强调色 ${hex}`}
              aria-pressed={cfg.accent === hex}
              className={`accent-swatch ${cfg.accent === hex ? "is-active" : ""}`}
              style={{ background: hex }}
              data-testid={`p10-accent-${hex.slice(1)}`}
              onClick={() => update({ accent: hex })}
            />
          ))}
        </div>

        <h3 className="section-title">圆滑程度</h3>
        <label className="slider-row">
          <input
            type="range"
            min={0}
            max={100}
            value={cfg.smooth}
            aria-label="圆滑程度"
            data-testid="p10-smooth"
            onChange={(e) => update({ smooth: Number(e.target.value) })}
          />
          <span className="slider-row__value">{cfg.smooth}%</span>
        </label>

        <h3 className="section-title">字号</h3>
        <label className="slider-row">
          <input
            type="range"
            min={85}
            max={130}
            step={5}
            value={cfg.fontScale}
            aria-label="字号"
            data-testid="p10-font"
            onChange={(e) => update({ fontScale: Number(e.target.value) })}
          />
          <span className="slider-row__value">{cfg.fontScale}%</span>
        </label>
        <p className="hint-line">在系统字号之上叠加缩放。</p>

          </>
        ) : null}

        {seg === "bg" ? (
          <>
        <h3 className="section-title">聊天背景</h3>
        <div className="notice-card" data-testid="p10-chatbg-global">
          <Icon name="image" size={16} />
          <span>全局背景{cfg.chatBg ? "（已设置）" : "（未设置，使用默认）"}</span>
          <button
            type="button"
            className="ghost-button ghost-button--sm"
            data-testid="p10-chatbg-pick"
            onClick={() => globalBgRef.current?.click()}
          >
            选图
          </button>
          {cfg.chatBg ? (
            <button
              type="button"
              className="ghost-button ghost-button--sm"
              data-testid="p10-chatbg-clear"
              onClick={() => update({ chatBg: null })}
            >
              清除
            </button>
          ) : null}
          <input
            ref={globalBgRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void setChatBgFor(null, e.target.files?.[0] ?? null)
                .then(() => setCfg(loadTheme()))
                .catch((err) => setBgError(String(err)));
              e.target.value = "";
            }}
          />
        </div>
        <div className="bg-swatches" data-testid="p10-chatbg-swatches" role="group" aria-label="聊天背景色块">
          {BG_SWATCHES.map((sw) => {
            const value = bgSwatchValue(sw);
            const active = cfg.chatBg === value;
            return (
              <button
                key={sw.id}
                type="button"
                className={active ? "is-active" : ""}
                style={{ background: sw.css }}
                aria-pressed={active}
                data-testid={`p10-chatbg-swatch-${sw.id}`}
                onClick={() => update({ chatBg: value })}
              >
                {sw.label}
              </button>
            );
          })}
        </div>
        <p className="hint-line">色块为全局背景；选图或单独为朋友设置时以其为准。</p>
        {friends.length === 0 ? (
          <p className="placeholder-note" data-testid="p10-chatbg-empty">
            还没有朋友，先新建朋友后可单独设置聊天背景；全局背景现在就能选。
          </p>
        ) : null}
        <label className="form-field">
          <span className="form-label">单独为某位朋友设置（优先于全局）</span>
          <select
            className="text-input"
            value={bgFriendId ?? ""}
            data-testid="p10-chatbg-friend-select"
            onChange={(e) => setBgFriendId(e.target.value || null)}
          >
            <option value="">不单独设置</option>
            {friends.map((f) => (
              <option key={f.id} value={f.id}>
                {displayName(f)}
              </option>
            ))}
          </select>
        </label>
        {bgFriendId ? (
          <div className="notice-card" data-testid="p10-chatbg-friend-row">
            <Avatar src={friends.find((f) => f.id === bgFriendId)?.avatar ?? null} name={displayName(friends.find((f) => f.id === bgFriendId) ?? { name: "友" })} size={28} />
            <span>
              {displayName(friends.find((f) => f.id === bgFriendId) ?? { name: "" })} 的聊天背景
              {hasOwnChatBg(bgFriendId) ? "（已设置）" : "（跟随全局）"}
            </span>
            <button
              type="button"
              className="ghost-button ghost-button--sm"
              data-testid="p10-chatbg-friend-pick"
              onClick={() => friendBgRef.current?.click()}
            >
              选图
            </button>
            <button
              type="button"
              className="ghost-button ghost-button--sm"
              data-testid="p10-chatbg-friend-clear"
              onClick={() =>
                void setChatBgFor(bgFriendId, null)
                  .then(() => setCfg(loadTheme()))
                  .catch((e) => setBgError(String(e)))
              }
            >
              清除
            </button>
            <input
              ref={friendBgRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                void setChatBgFor(bgFriendId, e.target.files?.[0] ?? null)
                  .then(() => setCfg(loadTheme()))
                  .catch((err) => setBgError(String(err)));
                e.target.value = "";
              }}
            />
          </div>
        ) : null}

          </>
        ) : null}

        {seg === "bubble" ? (
          <>
        <h3 className="section-title">气泡样式</h3>

        <div className="notice-card" data-testid="p10-bubble-style">
          <Icon name="message-circle" size={16} />
          <span>简洁圆角气泡（当前唯一风格；尖角尾巴暂不提供）</span>
        </div>

        <button
          type="button"
          className="provider-row"
          data-testid="p10-theme-pack-entry"
          onClick={() => navigate("/plugins")}
        >
          <Icon name="puzzle" size={20} />
          <span className="provider-row__text">
            <span className="provider-row__name">主题包</span>
            <span className="provider-row__meta">前往插件中心安装主题包</span>
          </span>
          <Icon name="chevron-right" size={18} className="entry-row__chevron" />
        </button>

        {/* M8 双层扩展：自定义 CSS（最高优先级层，06 Demo 外观页规格） */}
        <h3 className="section-title">自定义 CSS（最高层，覆盖以上全部）</h3>
        <div className="card" data-testid="p10-custom-css">
          <textarea
            className="text-input"
            rows={5}
            aria-label="自定义 CSS"
            placeholder={".app .bubble { border-radius: 18px; }"}
            data-testid="p10-custom-css-input"
            value={customCss}
            onChange={(e) => {
              setCustomCss(e.target.value);
              setCustomCssError(null);
            }}
          />
          <div className="form-actions">
            <button
              type="button"
              className="ghost-button"
              data-testid="p10-custom-css-clear"
              onClick={async () => {
                setCustomCss("");
                setCustomCssError(null);
                applyCustomCss(null);
                await api.settingSet(CUSTOM_CSS_SETTING_KEY, "").catch(() =>
                  setCustomCssError("已移除，但保存失败，重启后可能恢复，请重试"),
                );
              }}
            >
              一键恢复
            </button>
            <button
              type="button"
              className="primary-button"
              data-testid="p10-custom-css-save"
              onClick={async () => {
                // 保存前净化校验：非法 CSS 不保存、不注入，显示错误文案
                const scopeError = customCssScopeError(customCss);
                if (scopeError) {
                  setCustomCssError(scopeError);
                  return;
                }
                const checked = sanitizeCustomCss(customCss);
                if (!checked.ok) {
                  setCustomCssError(checked.error ?? "自定义 CSS 校验未通过，已拒绝保存。");
                  return;
                }
                setCustomCssError(null);
                applyCustomCss(checked.css);
                await api.settingSet(CUSTOM_CSS_SETTING_KEY, checked.css.trim()).catch(() =>
                  setCustomCssError("已应用，但保存失败，重启后会丢失，请重试保存"),
                );
              }}
            >
              保存并应用
            </button>
          </div>
          {customCssError ? (
            <p className="form-error" role="alert" data-testid="p10-custom-css-error">
              {customCssError}
            </p>
          ) : null}
          <p className="token-card__hint">只作用于展示层，保存前净化校验：禁止 :root/html/body/裸 *、@import、url() 外链与 data: 内嵌、position:fixed 全屏覆盖与 z-index 抢占；上限 32768 字符。校验不过整段不保存、不注入；「一键恢复」即移除回滚（安全界限见「我的 · 设计规格」页）。</p>
        </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
