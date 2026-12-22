// P10 主题外观（M3，K1A–K7A 全 A）：深色三档 / 强调色 / 圆滑程度 / 字号 / 聊天背景（全局+单朋友）/
// 气泡样式 / 主题包入口。全部参数走设计变量、即时生效、持久化、恢复默认一键还原；外观调整零 Token。
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, pluginApi, type FriendListItem, type InstalledPluginInfo } from "../lib/api";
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
import { Avatar } from "../components/Avatar";
import { SelectSheet } from "../components/SelectSheet";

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

/** 定版强调色五色（theme.ts ACCENT_PRESETS 单一数据源）：蓝灰/松绿/陶土/黛紫/墨灰。 */
const ACCENT5 = ACCENT_PRESETS;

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
  const [themePacks, setThemePacks] = useState<InstalledPluginInfo[]>([]);
  const [beautify, setBeautify] = useState<Record<string, string>>({});
  useEffect(() => {
    void pluginApi?.list?.().then((l) => setThemePacks(l.filter((x) => x.kind === "theme"))).catch(() => undefined);
    const keys = ["theme.bubbleStyle", "theme.beautify.bubbleShape", "theme.beautify.avatarShape", "theme.beautify.font", "theme.beautify.iconStroke", "theme.beautify.motion", "theme.beautify.cssDemo"];
    void Promise.all(keys.map(async (k) => [k, (await api.settingGet(k).catch(() => null)) ?? ""] as const))
      .then((rows) => setBeautify(Object.fromEntries(rows)));
  }, []);
  /** 美化/气泡设置：落 settings 并即时注入外观变量，聊天页与预览同源生效。 */
  const setBeautifyKey = (key: string, value: string, vars?: Record<string, string>) => {
    setBeautify((b) => ({ ...b, [key]: value }));
    void api.settingSet(key, value).catch(() => undefined);
    if (vars) setCfg((c) => { const next = { ...c, cssVars: { ...(c.cssVars ?? {}), ...vars } }; saveTheme(next); return next; });
  };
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
              // C组残差：恢复原版须整表回滚——美化/气泡样式设置与预览描边一并清，
              // 否则 cssVars 已清但设置残留，UI 仍显示选中且与实际不一致。
              setBeautify({});
              document.getElementById("xuyu-css-demo")?.remove();
              for (const k of ["theme.bubbleStyle", "theme.beautify.bubbleShape", "theme.beautify.avatarShape", "theme.beautify.font", "theme.beautify.iconStroke", "theme.beautify.motion", "theme.beautify.cssDemo"]) {
                void api.settingSet(k, "").catch(() => undefined);
              }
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
            <div className="theme-preview__bubble theme-preview__bubble--friend">这样看，舒服吗？</div>
            <div className="theme-preview__bubble theme-preview__bubble--mine">舒服，就这样。</div>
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
              ["style", "外观"],
              ["bg", "气泡与背景"],
              ["bubble", "主题包"],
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

        <h3 className="section-title">强调色（全 App 唯一强调）</h3>
        <div className="accent-swatches" data-testid="p10-accent">
          {ACCENT5.map(([hex, name]) => (
            <button
              key={hex}
              type="button"
              aria-label={`强调色 ${name} ${hex}`}
              aria-pressed={cfg.accent === hex}
              className={`accent-swatch ${cfg.accent === hex ? "is-active" : ""}`}
              style={{ background: hex }}
              data-testid={`p10-accent-${hex.slice(1)}`}
              onClick={() => {
                update({ accent: hex });
                // 气泡「强调色」样式的填充色随强调色走，不停留在旧色
                if (beautify["theme.bubbleStyle"] === "accent") {
                  setCfg((c) => { const next = { ...c, accent: hex, cssVars: { ...(c.cssVars ?? {}), "--bubble-self": hex, "--bubble-me": hex } }; saveTheme(next); return next; });
                }
              }}
            />
          ))}
        </div>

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
          <span className="slider-row__value">{Math.round(15 * cfg.fontScale / 100)}px · {cfg.fontScale}%</span>
        </label>
        <p className="hint-line">同时尊重系统字体缩放；导航栏与正文一起变。</p>

        <h3 className="section-title">圆角</h3>
        <div className="segmented" data-testid="p10-smooth">
          {([[15, "利落"], [50, "标准"], [85, "圆润"]] as const).map(([v, label]) => (
            <button key={v} type="button" className={`segmented__item ${cfg.smooth === v ? "is-active" : ""}`}
              aria-pressed={cfg.smooth === v} data-testid={`p10-radius-${v}`}
              onClick={() => update({ smooth: v })}>{label}</button>
          ))}
        </div>

          </>
        ) : null}

        {seg === "bg" ? (
          <>
        <h3 className="section-title">气泡样式</h3>
        <div className="segmented" data-testid="p10-bubble-style">
          {([["gray", "浅灰填充"], ["outline", "描边"], ["accent", "强调色"]] as const).map(([v, label]) => (
            <button key={v} type="button" className={`segmented__item ${(beautify["theme.bubbleStyle"] || "gray") === v ? "is-active" : ""}`}
              aria-pressed={(beautify["theme.bubbleStyle"] || "gray") === v} data-testid={`p10-bubble-${v}`}
              onClick={() => setBeautifyKey("theme.bubbleStyle", v,
                v === "gray" ? { "--bubble-self": "light-dark(#e6edf6,#2a3c52)", "--bubble-other": "light-dark(#f4f5f7,#26292d)", "--bubble-me": "light-dark(#e6edf6,#2a3c52)", "--bubble-them": "light-dark(#f4f5f7,#26292d)", "--bubble-border-width": "0px", "--bubble-border-color": "transparent", "--bubble-self-text": "var(--ink)" }
                : v === "outline" ? { "--bubble-self": "transparent", "--bubble-other": "transparent", "--bubble-me": "transparent", "--bubble-them": "transparent", "--bubble-border-width": "1px", "--bubble-border-color": "var(--accent)", "--bubble-self-text": "var(--ink)" }
                : { "--bubble-self": cfg.accent, "--bubble-other": "light-dark(#f4f5f7,#26292d)", "--bubble-me": cfg.accent, "--bubble-them": "light-dark(#f4f5f7,#26292d)", "--bubble-border-width": "0px", "--bubble-border-color": "transparent", "--bubble-self-text": "#ffffff" })}>{label}</button>
          ))}
        </div>
        <p className="hint-line">描边为透明填充加真实边框，聊天与上方预览立即生效。</p>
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
        <p className="hint-line">可全局生效，也可在聊天设置里只给某位朋友换；选图或单独设置时以其为准。</p>
        {friends.length === 0 ? (
          <p className="placeholder-note" data-testid="p10-chatbg-empty">
            还没有朋友，先新建朋友后可单独设置聊天背景；全局背景现在就能选。
          </p>
        ) : null}
        <div className="form-field">
          <span className="form-label">单独为某位朋友设置（优先于全局）</span>
          <SelectSheet
            title="选择朋友"
            ariaLabel="单独为某位朋友设置聊天背景"
            triggerClassName="text-input"
            value={bgFriendId ?? ""}
            testId="p10-chatbg-friend-select"
            options={[
              { value: "", label: "不单独设置" },
              ...friends.map((f) => ({ value: f.id, label: displayName(f) })),
            ]}
            onChange={(v) => setBgFriendId(v || null)}
          />
        </div>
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
        <h3 className="section-title">已安装的主题包</h3>
        {themePacks.length === 0 ? (
          <p className="placeholder-note" data-testid="p10-theme-packs-empty">还没有已安装的主题包插件，去插件中心获取后会直接出现在这里。</p>
        ) : (
          <div className="entry-list" data-testid="p10-theme-packs">
            {themePacks.map((t) => (
              <div className="provider-row" key={t.id} data-testid={`p10-theme-pack-${t.id}`}>
                <Icon name="palette" size={20} />
                <span className="provider-row__text">
                  <span className="provider-row__name">{t.name}</span>
                  <span className="provider-row__meta">v{t.version} · {t.enabled ? "已启用" : "已停用"}{t.verified ? "" : " · 未签名 · 隔离运行"}</span>
                </span>
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/plugins")}>管理</button>
              </div>
            ))}
          </div>
        )}
        <button type="button" className="provider-row" data-testid="p10-theme-pack-entry" onClick={() => navigate("/plugins")}>
          <Icon name="puzzle" size={20} />
          <span className="provider-row__text">
            <span className="provider-row__name">去插件中心获取更多主题包</span>
            <span className="provider-row__meta">已安装的主题包会直接出现在上方列表</span>
          </span>
          <Icon name="chevron-right" size={18} className="entry-row__chevron" />
        </button>

        <h3 className="section-title">更多美化</h3>
        <p className="hint-line">选了立即生效，恢复原版外观会一并还原。</p>
        {([
          ["theme.beautify.bubbleShape", "气泡形状", [["orig", "原版"], ["round", "全圆"], ["square", "方正"], ["tail", "小尾巴"]],
            (v: string) => ({ "--bubble-radius": v === "round" ? "24px" : v === "square" ? "6px" : "18px", "--bubble-radius-me": v === "round" ? "24px" : v === "square" ? "6px" : "18px", "--bubble-tail-size": v === "tail" ? "6px" : "0px" })],
          ["theme.beautify.avatarShape", "头像形状", [["rounded", "圆角方"], ["circle", "正圆"], ["square", "方正"], ["ring", "描边环"]],
            (v: string) => ({
              "--avatar-radius-override": v === "circle" || v === "ring" ? "50%" : v === "square" ? "2px" : "",
              "--avatar-ring": v === "ring" ? "0 0 0 2px var(--accent)" : "",
            })],
          ["theme.beautify.font", "字体", [["system", "系统"], ["song", "宋体"], ["round", "圆体"]],
            (v: string) => ({ "--font-sans": v === "song" ? '"Songti SC","STSong",serif' : v === "round" ? '"Yuanti SC","PingFang SC",sans-serif' : '-apple-system,"PingFang SC",system-ui,sans-serif' })],
          ["theme.beautify.iconStroke", "图标线宽", [["thin", "细线"], ["orig", "原版"], ["bold", "粗线"]],
            (v: string) => ({ "--icon-stroke": v === "thin" ? "1.4" : v === "bold" ? "2.6" : "" })],
          ["theme.beautify.motion", "动效", [["soft", "柔和"], ["orig", "原版"], ["snappy", "利落"], ["off", "关闭"]],
            (v: string) => { const d = v === "off" ? "1ms" : v === "soft" ? "0.4s" : v === "snappy" ? "0.1s" : "0.25s"; return { "--dur-fast": d, "--dur-base": d, "--dur-sheet": d }; }],
        ] as const).map(([key, label, opts, vars]) => (
          <div className="form-field" key={key}>
            <span className="form-label">{label}</span>
            <div className="segmented" data-testid={`p10-beautify-${key.split(".").pop()}`}>
              {opts.map(([v, l]) => (
                <button key={v} type="button" className={`segmented__item ${(beautify[key] || opts[0][0]) === v ? "is-active" : ""}`}
                  aria-pressed={(beautify[key] || opts[0][0]) === v}
                  onClick={() => setBeautifyKey(key, v, vars ? vars(v) : undefined)}>{l}</button>
              ))}
            </div>
          </div>
        ))}
        <label className="switch-row" data-testid="p10-beautify-css-demo">
          <span>预览描边<small>给上方预览气泡加一圈虚线描边看看效果，关掉即移除。</small></span>
          <input type="checkbox" checked={beautify["theme.beautify.cssDemo"] === "1"}
            onChange={(e) => {
              const on = e.target.checked;
              setBeautifyKey("theme.beautify.cssDemo", on ? "1" : "0");
              document.getElementById("xuyu-css-demo")?.remove();
              if (on) {
                const st = document.createElement("style");
                st.id = "xuyu-css-demo";
                st.textContent = ".theme-preview__bubble{outline:2px dashed var(--accent);outline-offset:2px}";
                document.head.appendChild(st);
              }
            }} />
        </label>
        <p className="hint-line">主题包是原版外观的克制变体，装上即可在上方启用。</p>

        {/* M8 双层扩展：自定义 CSS（最高优先级层，06 Demo 外观页规格） */}
        <h3 className="section-title">自定义 CSS（覆盖以上全部）</h3>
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
          <p className="token-card__hint">只改变外观，不影响数据。保存前会做安全校验，外链与全屏覆盖类写法会被拒绝；上限 32768 字符。「一键恢复」即移除。</p>
        </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
