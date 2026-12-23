// P10 主题外观：只留主题（深色三档 / 字号 / 全局+单朋友聊天背景 / 主题包）。
// 1.0.16 简洁：圆角、背景色块、更多美化、预览描边删（装修交主题包插件）；
// 强调色 / 气泡样式 / 自定义 CSS 收高级区默认折叠。即时生效、持久化、零 Token。
import { SegmentedThumb } from "../components/SegmentedThumb";
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, pluginApi, SETTING_KEYS, type FriendListItem, type InstalledPluginInfo } from "../lib/api";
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
import { pluginTrust, TRUST_BADGE } from "../lib/plugin-trust";
import { Avatar } from "../components/Avatar";
import { SelectSheet } from "../components/SelectSheet";
import { ImageCropper } from "../components/ImageCropper";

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

/** 定版强调色五色（theme.ts ACCENT_PRESETS 单一数据源）：蓝灰/松绿/陶土/黛紫/墨灰。 */
const ACCENT5 = ACCENT_PRESETS;

export function AppearancePage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [cfg, setCfg] = useState<ThemeConfig>(loadTheme);
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [bgFriendId, setBgFriendId] = useState<string | null>(null);
  const [bgError, setBgError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false); // 强调色/气泡/CSS/动态封面 高级区默认折叠
  const [cover, setCover] = useState<string | null>(null);
  const [coverCropFile, setCoverCropFile] = useState<File | null>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void api.settingGet(SETTING_KEYS.momentsCover).then((v) => setCover(v || null)).catch(() => undefined);
  }, []);
  /** 动态封面持久化（自信息流迁入）：settings 表随备份 + localStorage 镜像。 */
  const persistCover = async (dataUrl: string | null) => {
    setCover(dataUrl);
    try {
      if (dataUrl) localStorage.setItem(SETTING_KEYS.momentsCover, dataUrl);
      else localStorage.removeItem(SETTING_KEYS.momentsCover);
    } catch { /* 配额不足时以 settings 表为准 */ }
    await api.settingSet(SETTING_KEYS.momentsCover, dataUrl ?? "").catch(() => undefined);
  };
  // 自定义 CSS 文本域状态（高级区内编辑）
  const [customCss, setCustomCss] = useState("");
  const [customCssError, setCustomCssError] = useState<string | null>(null);
  const [themePacks, setThemePacks] = useState<InstalledPluginInfo[]>([]);
  const [beautify, setBeautify] = useState<Record<string, string>>({});
  useEffect(() => {
    void pluginApi?.list?.().then((l) => setThemePacks(l.filter((x) => x.kind === "theme"))).catch(() => undefined);
    const keys = ["theme.bubbleStyle"];
    void Promise.all(keys.map(async (k) => [k, (await api.settingGet(k).catch(() => null)) ?? ""] as const))
      .then((rows) => setBeautify(Object.fromEntries(rows)));
  }, []);
  /** 气泡样式（高级区）：落 settings 并即时注入外观变量，聊天页与预览同源生效。 */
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

  // 圆角设置已删：旧值归一到标准档，不残留生效（装修交主题包）。
  useEffect(() => {
    if (cfg.smooth !== 50) update({ smooth: 50 });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 进页归一一次
  }, []);

  useEffect(() => {
    void api.friendList().then(setFriends).catch(() => undefined);
    // P06「聊天背景」行直达本页时，定位到该朋友的单独背景设置（M3 审计⑫）
    const hint = navHint.appearanceFriend;
    if (hint) {
      delete navHint.appearanceFriend;
      setBgFriendId(hint);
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
    <section className="secondary-page page-push" data-testid="secondary-P10" data-page-id="P10">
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
              // 恢复原版整表回滚：气泡样式与已删的旧美化键一并清，避免残留生效。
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

        <h3 className="section-title">深色模式</h3>
        <div className="segmented" role="radiogroup" aria-label="深色模式" data-testid="p10-dark">
<SegmentedThumb />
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
            triggerClassName="text-input pressable"
            testId="p10-chatbg-friend-select"
            value={bgFriendId ?? ""}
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
                  <span className="provider-row__meta">v{t.version} · {t.enabled ? "已启用" : "已停用"} · <span className={`plugin-trust-badge plugin-trust-badge--${pluginTrust(t)}`}>{TRUST_BADGE[pluginTrust(t)]}</span></span>
                </span>
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/plugins")}>管理</button>
              </div>
            ))}
          </div>
        )}
        <button type="button" className="provider-row pressable" data-testid="p10-theme-pack-entry" onClick={() => navigate("/plugins")}>
          <Icon name="puzzle" size={20} />
          <span className="provider-row__text">
            <span className="provider-row__name">去插件中心获取更多主题包</span>
            <span className="provider-row__meta">已安装的主题包会直接出现在上方列表</span>
          </span>
          <Icon name="chevron-right" size={18} className="entry-row__chevron" />
        </button>

        <div className="accordion" data-testid="p10-accordion-advanced">
          <button
            type="button"
            className="fold-header pressable"
            aria-expanded={advancedOpen}
            data-testid="p10-fold-advanced"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            高级：强调色 / 气泡样式 / 动态封面 / 自定义 CSS<Icon name="chevron-right" size={16} className="fold-header__chevron" />
          </button>
          {advancedOpen ? (
            <>
        <h3 className="section-title">动态封面</h3>
        <div className="detail-actions">
          <button type="button" className="ghost-button pressable" data-testid="p10-cover-change"
            onClick={() => coverInputRef.current?.click()}>换封面</button>
          {cover ? (
            <button type="button" className="ghost-button pressable" data-testid="p10-cover-reset"
              onClick={() => void persistCover(null)}>恢复默认封面</button>
          ) : null}
        </div>
        <input ref={coverInputRef} type="file" accept="image/*" hidden aria-label="选择封面背景图片"
          data-testid="p10-cover-input"
          onChange={(e) => { const f = e.target.files?.[0] ?? null; e.target.value = ""; if (f) setCoverCropFile(f); }} />
        {coverCropFile ? (
          <ImageCropper file={coverCropFile} aspect="wide" title="裁剪动态封面"
            onCancel={() => setCoverCropFile(null)}
            onConfirm={(dataUrl) => { setCoverCropFile(null); void persistCover(dataUrl); }} />
        ) : null}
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

        <h3 className="section-title">气泡样式</h3>
        <div className="segmented" data-testid="p10-bubble-style">
<SegmentedThumb />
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
        {/* 自定义 CSS（最高优先级层，高级区） */}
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
      </div>
    </section>
  );
}
