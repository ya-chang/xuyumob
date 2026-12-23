import { HoldConfirmButton } from "../components/HoldConfirm";
import { FoldSection } from "../components/FoldSection";
import { SegmentedThumb } from "../components/SegmentedThumb";
import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
// P14 设置：分组折叠（通用/聊天/通知与声音/朗读/隐私/危险区）一屏浏览，
// 默认展开第一组，展开态记住（localStorage）；折叠只收起呈现，设置值都在本页状态里不丢。
// 开关与聊天页同源（settings 表），即时生效；打开页面零 Token。
// 1.0.16 简洁：提示音音色/朗读音色/语言入口/清除缓存/人味改写/锁屏预览删，
// 提示音只留总开关（固定一种音色），朗读只留语速+试听。
import { useEffect, useState, type ReactNode } from "react";
import type { ReactElement } from "react";
import { Icon, type IconName } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import {
  MEMORY_SUMMARY_TOKEN_BUDGET_MAX,
  MEMORY_SUMMARY_TOKEN_BUDGET_MIN,
  MEMORY_TOKEN_BUDGET_MAX,
  MEMORY_TOKEN_BUDGET_MIN,
  RECENT_ROUNDS_MAX,
  RECENT_ROUNDS_MIN,
  SETTING_KEYS,
  api,
  appApi,
  parseMemoryTokenBudget,
  parseRecentRounds,
  parseSummaryTokenBudget,
  pluginApi,
  type LockTiming,
} from "../lib/api";
import { useLang, type I18nKey } from "../lib/i18n";
import { speakWithVoice, vibrateIfEnabled } from "../lib/notify";
import { goBack, navigate, type TabKey } from "../lib/router";
import { PluginSlot } from "../components/PluginSlot";

function fmtToggle(v: string | null, def: boolean): boolean {
  if (v == null) return def;
  return v === "1" || v === "true";
}

async function loadSetting(key: string, def: string): Promise<string> {
  try {
    return (await api.settingGet(key)) ?? def;
  } catch {
    return def;
  }
}

// ---------------------------------------------------------------------------
// 折叠展开态记忆：FoldSection 只收 defaultOpen，展开/收起在此镜像记录，
// 下次进设置页按上次的展开态打开；无记录时默认只展开第一组（一屏浏览）。
// ---------------------------------------------------------------------------
const FOLDS_KEY = "xuyu.settings.folds";

function loadFolds(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(FOLDS_KEY) ?? "null") as unknown;
    if (raw && typeof raw === "object") return raw as Record<string, boolean>;
  } catch {
    /* 损坏按无记录 */
  }
  return {};
}

export function SettingsPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const { lang, t } = useLang();
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wipeAck, setWipeAck] = useState(false);
  const [toast, setToast] = useToast();
  const [notifyGranted, setNotifyGranted] = useState<boolean | null>(null);
  const [wiping, setWiping] = useState(false);
  const [folds, setFolds] = useState<Record<string, boolean>>(loadFolds);
  const [pluginCounts, setPluginCounts] = useState<{ total: number; enabled: number } | null>(null);

  useEffect(() => {
    void (async () => {
      const keys = [...Object.values(SETTING_KEYS), "notify.sound_choice", "notify.vibrate"]; // sound_choice 只读旧 silent 判关，不再提供音色选择
      const entries = await Promise.all(keys.map(async (k) => [k, await loadSetting(k, "")] as const));
      const loaded = Object.fromEntries(entries);
      // 定版免打扰默认 23:00–08:00：未设置过时落库，聊天页 consumer 读到的就是定版值
      if (!loaded[SETTING_KEYS.notifyQuietStart]) { loaded[SETTING_KEYS.notifyQuietStart] = "23:00"; void api.settingSet(SETTING_KEYS.notifyQuietStart, "23:00").catch(() => undefined); }
      if (!loaded[SETTING_KEYS.notifyQuietEnd]) { loaded[SETTING_KEYS.notifyQuietEnd] = "08:00"; void api.settingSet(SETTING_KEYS.notifyQuietEnd, "08:00").catch(() => undefined); }
      setValues(loaded);
      pluginApi.list().then((l) => setPluginCounts({ total: l.length, enabled: l.filter((x) => x.enabled).length })).catch(() => undefined);
      // 通知权限真实状态（Android 13+ 运行时权限）
      appApi.notifyGranted().then((r) => setNotifyGranted(r.granted)).catch(() => setNotifyGranted(null));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载时加载一次全部设置
  }, []);

  /** 设置写入：乐观更新 + 失败回滚（写失败还原旧值并提示）；返回是否落库成功。 */
  const set = (key: string, value: string): Promise<boolean> => {
    const prev = values[key] ?? "";
    setValues((v) => ({ ...v, [key]: value }));
    return api
      .settingSet(key, value)
      .then(() => true)
      .catch(() => {
        setValues((v) => ({ ...v, [key]: prev }));
        setToast(t("settings.saveFailed"));
        return false;
      });
  };

  /** 锁配置写 settings 后镜像到 Kotlin 侧（冷启动恒锁 + 离开后三档时机真锁消费）。
   *  关闭应用锁、放宽时机（immediate→1m/5m、1m→5m）先走生物验证
   *  （Kotlin 鉴权窗校验，防未鉴权弱化绕过）；收紧/开启不需验证。
   *  Kotlin 拒绝时回滚 settings 旧值，避免 settings 与 Kotlin 镜像不一致。
   *  旧值 cold/background 迁移口径：cold→immediate、background→immediate。 */
  const normalizeLockTiming = (v: string | undefined): LockTiming =>
    v === "1m" || v === "5m" ? v : "immediate";
  const timingRank = (v: LockTiming): number => (v === "5m" ? 2 : v === "1m" ? 1 : 0);
  const setLock = (key: string, value: string) => {
    const wasEnabled = fmtToggle(values[SETTING_KEYS.lockEnabled] ?? null, false);
    const enabled = key === SETTING_KEYS.lockEnabled ? value === "1" : wasEnabled;
    const oldTiming = normalizeLockTiming(values[SETTING_KEYS.lockTiming]);
    const timing = normalizeLockTiming(key === SETTING_KEYS.lockTiming ? value : values[SETTING_KEYS.lockTiming]);
    const apply = async () => {
      const prev = values[key] ?? "";
      if (!(await set(key, value))) return; // settings 写失败已回滚提示，不镜像 Kotlin
      try {
        await appApi.lockSetConfig(enabled, timing);
      } catch (e) {
        // Kotlin 拒绝（如鉴权窗过期/无凭据）：回滚 settings 与镜像保持一致。
        const rolled = await set(key, prev);
        setToast(rolled ? String(e) : `${String(e)}；设置回滚失败，请重进设置页确认`);
      }
    };
    const disabling = wasEnabled && !enabled;
    const relaxing = wasEnabled && enabled && timingRank(timing) > timingRank(oldTiming);
    if (disabling || relaxing) {
      void appApi
        .lockAuth(t(disabling ? "lock.disableAuth" : "lock.relaxAuth"))
        .then((r) =>
          r.ok ? apply() : setToast(t(disabling ? "lock.disableCancelled" : "lock.relaxCancelled")),
        )
        .catch((e) => setToast(String(e)));
    } else {
      void apply();
    }
  };

  const toggle = (key: string, def: boolean) => fmtToggle(values[key] ?? null, def);

  /** 分组折叠：标题行可点、箭头旋转（FoldSection 样式），展开态镜像记忆。 */
  const fold = (id: string, titleKey: I18nKey, defaultOpen: boolean, children: ReactNode) => (
    <div
      className="accordion"
      key={id}
      onClickCapture={(e) => {
        const header = (e.target as HTMLElement).closest(".fold-header");
        if (!header || header.closest("section")?.dataset.testid !== id) return;
        setFolds((prev) => {
          const next = { ...prev, [id]: !(prev[id] ?? defaultOpen) };
          try {
            localStorage.setItem(FOLDS_KEY, JSON.stringify(next));
          } catch {
            /* 记忆写失败只影响下次默认展开 */
          }
          return next;
        });
      }}
    >
      <FoldSection title={t(titleKey)} testId={id} defaultOpen={folds[id] ?? defaultOpen}>
        {children}
      </FoldSection>
    </div>
  );

  // 1.0.14 提示音总开关默认关；旧版选「无声」时总开关已被写关，旧 silent 值再兜底判关。
  // 1.0.16 音色选择删：固定默认音色，开启总开关时清掉旧 silent 残值（见下方 onChange）。
  const soundOn = toggle(SETTING_KEYS.notifySound, false) && values["notify.sound_choice"] !== "silent";

  return (
    <section className="secondary-page page-push" data-testid="secondary-P14" data-page-id="P14">
      <PageHeader title={t("settings.title")} onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P14" />
      <div className="page-scroll" data-testid="secondary-scroll-P14">
        {fold(
          "p14-fold-general",
          "group.general",
          true,
          <>
            {/* 入口行：与外观/模型/备份/插件/关于页同源跳转，不重复实现 */}
            <div className="entry-list">
              {(
                [
                  ["/appearance", "palette", "entry.appearance", "entry.appearanceMeta"],
                  ["/model-service", "server", "entry.model", "entry.modelMeta"],
                  ["/backup", "database", "entry.backup", "entry.backupMeta"],
                  ["/plugins", "puzzle", "entry.plugins", "entry.pluginsMeta"],
                  ["/about", "info", "entry.about", "entry.aboutMeta"],
                ] as const
              ).map(([path, icon, titleKey, metaKey]) => (
                <button key={path} type="button" className="provider-row pressable" onClick={() => navigate(path)}>
                  <Icon name={icon as IconName} size={20} />
                  <span className="provider-row__text">
                    <span className="provider-row__name">{t(titleKey)}</span>
                    <span className="provider-row__meta">{path === "/plugins" && pluginCounts ? `${t(metaKey)} · 已装 ${pluginCounts.total} · 已启用 ${pluginCounts.enabled}` : path === "/about" ? `${t(metaKey)} · ${__APP_VERSION__}` : t(metaKey)}</span>
                  </span>
                  <Icon name="chevron-right" size={18} className="entry-row__chevron" />
                </button>
              ))}
            </div>
            {/* 插件宿主：设置页插件槽（仅启用插件时呈现） */}
            <PluginSlot id="settings.plugins" />
          </>,
        )}

        {fold(
          "p14-fold-chat",
          "group.chat",
          false,
          <>
            <div className="detail-actions detail-actions--switches">
              <label className="switch-row toggle" data-testid="p14-show-thinking">
                <span>{t("chat.showThinking")}<small>{t("chat.showThinkingHint")}</small></span>
                <input
                  type="checkbox"
                  checked={toggle(SETTING_KEYS.showThinking, false)}
                  onChange={(e) => void set(SETTING_KEYS.showThinking, e.target.checked ? "1" : "0")}
                />
              </label>
              <label className="switch-row toggle" data-testid="p14-show-usage">
                <span>{t("chat.tokenDisplay")}<small>{t("chat.tokenDisplayHint")}</small></span>
                <input
                  type="checkbox"
                  checked={toggle(SETTING_KEYS.showTokenUsage, true)}
                  onChange={(e) => void set(SETTING_KEYS.showTokenUsage, e.target.checked ? "1" : "0")}
                />
              </label>
              <label className="switch-row toggle" data-testid="p14-enter-send">
                <span>{t("chat.enterSend")}<small>{t("chat.enterSendHint")}</small></span>
                <input
                  type="checkbox"
                  checked={toggle(SETTING_KEYS.enterSend, true)}
                  onChange={(e) => void set(SETTING_KEYS.enterSend, e.target.checked ? "1" : "0")}
                />
              </label>
            </div>
            <div className="form-field">
              <span className="form-label">{t("chat.splitPace")}</span>
              <div className="segmented" data-testid="p14-split-pace">
<SegmentedThumb />
                {(
                  [
                    ["fast", "pace.fast"],
                    ["normal", "pace.normal"],
                    ["slow", "pace.slow"],
                  ] as const
                ).map(([v, labelKey]) => (
                  <button
                    key={v}
                    type="button"
                    className={`segmented__item ${(values[SETTING_KEYS.splitPace] || "normal") === v ? "is-active" : ""}`}
                    aria-pressed={(values[SETTING_KEYS.splitPace] || "normal") === v}
                    onClick={() => void set(SETTING_KEYS.splitPace, v)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>
            <div className="form-field">
              <span className="form-label">{t("chat.summaryMode")}<small>{t("chat.summaryModeHint")}</small></span>
              <div className="segmented" data-testid="p14-summary-mode">
<SegmentedThumb />
                {([["local", "summary.local"], ["llm", "summary.llm"]] as const).map(([v, labelKey]) => (
                  <button key={v} type="button" className={`segmented__item ${(values[SETTING_KEYS.summaryMode] || "local") === v ? "is-active" : ""}`}
                    aria-pressed={(values[SETTING_KEYS.summaryMode] || "local") === v}
                    onClick={() => void set(SETTING_KEYS.summaryMode, v)}>{t(labelKey)}</button>
                ))}
              </div>
            </div>
            <label className="form-field">
              <span className="form-label">{t("chat.memoryTokenBudget")}<small>{t("chat.memoryTokenBudgetHint")}</small></span>
              <input
                type="range"
                min={MEMORY_TOKEN_BUDGET_MIN}
                max={MEMORY_TOKEN_BUDGET_MAX}
                step={100}
                value={parseMemoryTokenBudget(values[SETTING_KEYS.memoryTokenBudget])}
                data-testid="p14-memory-token-budget"
                aria-label={t("chat.memoryTokenBudget")}
                onChange={(e) => void set(SETTING_KEYS.memoryTokenBudget, e.target.value)}
              />
              <span className="form-label">{parseMemoryTokenBudget(values[SETTING_KEYS.memoryTokenBudget])} Token</span>
            </label>
            <label className="form-field">
              <span className="form-label">{t("chat.summaryTokenBudget")}<small>{t("chat.summaryTokenBudgetHint")}</small></span>
              <input
                type="range"
                min={MEMORY_SUMMARY_TOKEN_BUDGET_MIN}
                max={MEMORY_SUMMARY_TOKEN_BUDGET_MAX}
                step={50}
                value={parseSummaryTokenBudget(values[SETTING_KEYS.summaryTokenBudget])}
                data-testid="p14-summary-token-budget"
                aria-label={t("chat.summaryTokenBudget")}
                onChange={(e) => void set(SETTING_KEYS.summaryTokenBudget, e.target.value)}
              />
              <span className="form-label">{parseSummaryTokenBudget(values[SETTING_KEYS.summaryTokenBudget])} Token</span>
            </label>
            <label className="form-field">
              <span className="form-label">{t("chat.recentRounds")}<small>{t("chat.recentRoundsHint")}</small></span>
              <input
                type="range"
                min={RECENT_ROUNDS_MIN}
                max={RECENT_ROUNDS_MAX}
                step={5}
                value={parseRecentRounds(values[SETTING_KEYS.recentRounds])}
                data-testid="p14-recent-rounds"
                aria-label={t("chat.recentRounds")}
                onChange={(e) => void set(SETTING_KEYS.recentRounds, e.target.value)}
              />
              <span className="form-label">{parseRecentRounds(values[SETTING_KEYS.recentRounds])} 轮</span>
            </label>
          </>,
        )}

        {fold(
          "p14-fold-notify",
          "group.notify",
          false,
          <>
            {/* 1.0.14 通知布局重写：不用 .detail-actions（social.css 把子项三等分挤压，
                权限文案被压成竖排）；整区走 forms.css 的 .notify-* 专属类名纵列整行。 */}
            <div className="notify-block">
              <label className="switch-row toggle" data-testid="p14-notify">
                <span>{t("notify.enabled")}<small>{t("notify.enabledHint")}</small></span>
                <input
                  type="checkbox"
                  checked={toggle(SETTING_KEYS.notifyEnabled, true)}
                  onChange={(e) => {
                    void set(SETTING_KEYS.notifyEnabled, e.target.checked ? "1" : "0");
                    if (e.target.checked) {
                      void appApi.notifyRequest().then((r) => setNotifyGranted(r.granted)).catch(() => undefined);
                    }
                  }}
                />
              </label>
              <label className="switch-row toggle" data-testid="p14-notify-sound-master">
                <span>{t("notify.sound")}<small>{t("notify.soundHint")}</small></span>
                <input
                  type="checkbox"
                  checked={soundOn}
                  onChange={(e) => {
                    void set(SETTING_KEYS.notifySound, e.target.checked ? "1" : "0");
                    // 清旧版 silent 残值：固定默认音色，不再被旧值判关
                    if (e.target.checked && values["notify.sound_choice"] === "silent") {
                      void set("notify.sound_choice", "dingdong");
                    }
                  }}
                />
              </label>
              <label className="switch-row toggle" data-testid="p14-notify-vibrate">
                <span>{t("notify.vibrate")}<small>{t("notify.vibrateHint")}</small></span>
                <input type="checkbox" checked={toggle("notify.vibrate", true)}
                  onChange={(e) => { void set("notify.vibrate", e.target.checked ? "1" : "0"); vibrateIfEnabled(e.target.checked); }} />
              </label>
              {/* 权限状态整行 */}
              <div className="notify-actions">
                <span className="notify-permission" data-testid="p14-notify-permission">
                  {t("notify.permission")}
                  {notifyGranted == null ? t("notify.permissionUnknown") : notifyGranted ? t("notify.permissionGranted") : t("notify.permissionDenied")}
                </span>
                {notifyGranted === false ? (
                  <button
                    type="button"
                    className="ghost-button ghost-button--sm"
                    data-testid="p14-notify-permission-request"
                    onClick={() => {
                      void appApi
                        .notifyRequest()
                        .then((r) => {
                          setNotifyGranted(r.granted);
                          if (!r.granted && r.requested) setToast(t("notify.permissionAskInDialog"));
                        })
                        .catch(() => setToast(t("notify.permissionFailed")));
                    }}
                  >
                    {t("notify.permissionRequest")}
                  </button>
                ) : null}
              </div>
              <div className="notify-quiet">
                <span className="form-label">{t("notify.quiet")}</span>
                <div className="notify-quiet__row">
                  <input
                    className="text-input"
                    type="time"
                    value={values[SETTING_KEYS.notifyQuietStart] || "23:00"}
                    data-testid="p14-quiet-start" aria-label="免打扰开始时间"
                    onChange={(e) => void set(SETTING_KEYS.notifyQuietStart, e.target.value)}
                  />
                  <span>{t("notify.quietTo")}</span>
                  <input
                    className="text-input"
                    type="time"
                    value={values[SETTING_KEYS.notifyQuietEnd] || "08:00"}
                    data-testid="p14-quiet-end" aria-label="免打扰结束时间"
                    onChange={(e) => void set(SETTING_KEYS.notifyQuietEnd, e.target.value)}
                  />
                </div>
              </div>
            </div>
          </>,
        )}

        {fold(
          "p14-fold-tts",
          "group.tts",
          false,
          <>
            <div className="form-field">
              <button type="button" className="ghost-button ghost-button--sm pressable" data-testid="p14-tts-preview"
                onClick={() => {
                  // 试听与聊天朗读同一口径；音色固定系统默认（1.0.16 删音色选择）。
                  const ok = speakWithVoice(t("tts.sample"), {
                    rate: Number(values[SETTING_KEYS.ttsRate] || 1),
                    voice: "default",
                    lang: lang === "zh" ? "zh-CN" : "en-US",
                  });
                  if (!ok) setToast(t("tts.unsupported"));
                }}>{t("tts.preview")}</button>
            </div>
            <label className="form-field">
              <span className="form-label">{t("tts.rate")}</span>
              <input
                type="range"
                min={50}
                max={200}
                step={10}
                value={Number(values[SETTING_KEYS.ttsRate] || 1) * 100}
                data-testid="p14-tts-rate"
                onChange={(e) => void set(SETTING_KEYS.ttsRate, String(Number(e.target.value) / 100))}
              />
              <span className="form-label">{Number(values[SETTING_KEYS.ttsRate] || 1).toFixed(1)}x</span>
            </label>
            <p className="placeholder-note" data-testid="p14-tts-note">
              {t("tts.note")}
            </p>
          </>,
        )}

        {fold(
          "p14-fold-lock",
          "group.privacy",
          false,
          <>
            <div className="detail-actions detail-actions--switches">
              <label className="switch-row toggle" data-testid="p14-lock">
                <span>{t("privacy.lock")}<small>{t("privacy.lockHint")}</small></span>
                <input
                  type="checkbox"
                  checked={toggle(SETTING_KEYS.lockEnabled, false)}
                  onChange={(e) => setLock(SETTING_KEYS.lockEnabled, e.target.checked ? "1" : "0")}
                />
              </label>
            </div>
            <div className="form-field">
              <span className="form-label">{t("privacy.lockTiming")}<small>冷启动恒锁；离开应用后按所选时机再锁</small></span>
              <div className="segmented" data-testid="p14-lock-timing">
<SegmentedThumb />
                {(
                  [
                    ["immediate", "lock.immediate"],
                    ["1m", "lock.1m"],
                    ["5m", "lock.5m"],
                  ] as const
                ).map(([v, labelKey]) => {
                  const cur = values[SETTING_KEYS.lockTiming] === "1m" || values[SETTING_KEYS.lockTiming] === "5m"
                    ? values[SETTING_KEYS.lockTiming] : "immediate";
                  return (
                    <button
                      key={v}
                      type="button"
                      className={`segmented__item ${cur === v ? "is-active" : ""}`}
                      aria-pressed={cur === v}
                      data-testid={`p14-lock-timing-${v}`}
                      disabled={!toggle(SETTING_KEYS.lockEnabled, false)}
                      onClick={() => setLock(SETTING_KEYS.lockTiming, v)}
                    >
                      {t(labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>
          </>,
        )}

        {fold(
          "p14-fold-danger",
          "group.danger",
          false,
          <>
            <div className="notice-card notice-card--warn" data-testid="p14-danger">
              <Icon name="circle-alert" size={16} />
              <span>{t("danger.wipeHint")}</span>
              <button
                type="button"
                className="danger-button danger-button--sm"
                data-testid="p14-wipe"
                onClick={() => setConfirmWipe(true)}
              >
                {t("danger.wipe")}
              </button>
            </div>
          </>,
        )}
      </div>

      {toast ? (
        <div className="toast" role="status" data-testid="p14-toast">
          {toast}
        </div>
      ) : null}

      {confirmWipe ? (
        <Sheet onClose={() => { setConfirmWipe(false); setWipeAck(false); }} testId="p14-wipe-dialog" closeOnMask={false} closeDisabled={wiping} title={<>{t("danger.wipeTitle")}</>}>
            <p className="form-error">{t("danger.wipeBody")}</p>
            <label className="switch-row">
              <span>{t("danger.wipeAck")}</span>
              <input type="checkbox" checked={wipeAck} onChange={(e) => setWipeAck(e.target.checked)} />
            </label>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={wiping} data-testid="p14-wipe-backup-first"
                onClick={() => { setConfirmWipe(false); setWipeAck(false); navigate("/backup"); }}>
                先去备份
              </button>
              <button type="button" className="ghost-button" disabled={wiping} onClick={() => { setConfirmWipe(false); setWipeAck(false); }}>
                {t("danger.cancel")}
              </button>
              <HoldConfirmButton className={`danger-button hold-confirm${wiping ? " btn-loading" : ""}`} disabled={!wipeAck || wiping} testId="p14-wipe-confirm" onConfirm={async () => {
                  if (wiping) return;
                  setWiping(true);
                  try {
                    await api.dataWipeAll();
                    try {
                      localStorage.clear();
                    } catch {
                      /* 忽略：localStorage 不可用 */
                    }
                    setConfirmWipe(false);
                    setWipeAck(false);
                    setToast(t("danger.wiped"));
                  } catch (e) {
                    setToast(String(e));
                  } finally {
                    setWiping(false);
                  }
                }}>
                {wiping ? t("danger.wiping") : t("danger.wipeConfirm")}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}
