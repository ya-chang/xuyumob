import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
// P14 设置（M3，R1A–R7A 全 A）：分组列表 / 聊天细节 / 通知 / 语音 / 应用锁 / 语言 / 危险区。
// 开关与 P05 聊天页同源（settings 表），即时生效；打开页面零 Token。
// UI 重做轮 M6U-B：分组折叠（FoldSection）+ 设置写失败回滚 + 开发文案清零。
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Icon, type IconName } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { SETTING_KEYS, api, appApi, playNotifySound } from "../lib/api";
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

export function SettingsPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wipeAck, setWipeAck] = useState(false);
  const [toast, setToast] = useToast();
  const [notifyGranted, setNotifyGranted] = useState<boolean | null>(null);
  const [wiping, setWiping] = useState(false);
  const [cacheBytes, setCacheBytes] = useState<number | null>(null);
  const measureCache = async () => {
    try {
      const est = await navigator.storage?.estimate?.();
      if (est?.usage != null) { setCacheBytes(est.usage); return; }
    } catch { /* 回退本地估算 */ }
    let n = 0;
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i) ?? ""; n += k.length + (localStorage.getItem(k)?.length ?? 0); } } catch { /* ignore */ }
    setCacheBytes(n * 2);
  };

  useEffect(() => {
    void (async () => {
      const keys = [...Object.values(SETTING_KEYS), "notify.sound_choice", "notify.vibrate", "tts.voice", "app.language"];
      const entries = await Promise.all(keys.map(async (k) => [k, await loadSetting(k, "")] as const));
      setValues(Object.fromEntries(entries));
      // M4 审计① P1：通知权限真实状态（Android 13+ 运行时权限）
      appApi.notifyGranted().then((r) => setNotifyGranted(r.granted)).catch(() => setNotifyGranted(null));
      void measureCache();
    })();
  }, []);

  /** 设置写入：乐观更新 + 失败回滚（UI 重做轮 M6U-B：设置竞态回滚——写失败还原旧值并提示）。 */
  const set = (key: string, value: string) => {
    const prev = values[key] ?? "";
    setValues((v) => ({ ...v, [key]: value }));
    void api.settingSet(key, value).catch(() => {
      setValues((v) => ({ ...v, [key]: prev }));
      setToast("保存失败，已还原上一个值");
    });
  };

  /** M4 审计① P1：锁配置写 settings 后镜像到 Kotlin 侧（冷启动/切后台真锁消费）。
   *  M5 修复轮 P1-28：关闭应用锁先走生物验证（后端 60s 鉴权窗校验，防未鉴权关锁绕过）。 */
  const setLock = (key: string, value: string) => {
    const enabled = key === SETTING_KEYS.lockEnabled ? value === "1" : fmtToggle(values[SETTING_KEYS.lockEnabled] ?? null, false);
    const timing = key === SETTING_KEYS.lockTiming ? value : values[SETTING_KEYS.lockTiming] || "cold";
    const apply = () => {
      set(key, value);
      void appApi
        .lockSetConfig(enabled, timing === "background" ? "background" : "cold")
        .catch((e) => setToast(String(e)));
    };
    if (key === SETTING_KEYS.lockEnabled && !enabled) {
      void appApi
        .lockAuth("关闭应用锁需验证身份")
        .then((r) => (r.ok ? apply() : setToast("验证未完成，应用锁保持开启")))
        .catch((e) => setToast(String(e)));
    } else {
      apply();
    }
  };

  const toggle = (key: string, def: boolean) => fmtToggle(values[key] ?? null, def);

  return (
    <section className="secondary-page" data-testid="secondary-P14" data-page-id="P14">
      <PageHeader title="设置" onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P14" />
      <div className="page-scroll" data-testid="secondary-scroll-P14">
        {/* 入口行：与 P10/P12/P13 同源跳转，不重复实现 */}
        <h3 className="section-title">通用</h3>
        <div className="entry-list">
          {[
            ["/appearance", "palette", "主题外观", "深色 / 强调色 / 圆滑 / 字号 / 聊天背景"],
            ["/model-service", "server", "模型服务", "服务商、模型与 Token 预算"],
            ["/backup", "database", "数据备份", "导出与恢复"],
            ["/plugins", "puzzle", "插件中心", "安装、启用与权限管理"],
            ["/about", "info", "关于与检查更新", "版本、隐私与手动更新"],
          ].map(([path, icon, title, meta]) => (
            <button key={path} type="button" className="provider-row" onClick={() => navigate(path)}>
              <Icon name={icon as IconName} size={20} />
              <span className="provider-row__text">
                <span className="provider-row__name">{title}</span>
                <span className="provider-row__meta">{meta}</span>
              </span>
              <Icon name="chevron-right" size={18} className="entry-row__chevron" />
            </button>
          ))}
        </div>

        {/* 插件宿主：设置页插件槽（仅启用插件时呈现） */}
        <PluginSlot id="settings.plugins" />

        <h3 className="section-title" data-testid="p14-fold-chat">{"聊天"}</h3>
        <div className="detail-actions detail-actions--switches">
          <label className="switch-row" data-testid="p14-show-thinking">
            <span>显示模型思考<small>默认关；模型内部推理，非朋友发言，开启后折叠一行</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.showThinking, false)}
              onChange={(e) => set(SETTING_KEYS.showThinking, e.target.checked ? "1" : "0")}
            />
          </label>
          <label className="switch-row" data-testid="p14-show-usage">
            <span>气泡下 Token 显示<small>每轮入 / 出 / 合计；默认关，服务商未返回时不显示</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.showTokenUsage, false)}
              onChange={(e) => set(SETTING_KEYS.showTokenUsage, e.target.checked ? "1" : "0")}
            />
          </label>
          <label className="switch-row" data-testid="p14-enter-send">
            <span>回车发送<small>关闭则回车换行</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.enterSend, true)}
              onChange={(e) => set(SETTING_KEYS.enterSend, e.target.checked ? "1" : "0")}
            />
          </label>
          <label className="switch-row" data-testid="p14-humanizer">
            <span>人味改写<small>默认关闭；开启后对回复做口语化改写</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.humanizer, false)}
              onChange={(e) => set(SETTING_KEYS.humanizer, e.target.checked ? "1" : "0")}
            />
          </label>
        </div>
        <div className="form-field">
          <span className="form-label">分条回复节奏（打字节奏）</span>
          <div className="segmented" data-testid="p14-split-pace">
            {(
              [
                ["fast", "快"],
                ["normal", "中"],
                ["slow", "慢"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={`segmented__item ${(values[SETTING_KEYS.splitPace] || "normal") === v ? "is-active" : ""}`}
                aria-pressed={(values[SETTING_KEYS.splitPace] || "normal") === v}
                onClick={() => set(SETTING_KEYS.splitPace, v)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>


        <div className="form-field">
          <span className="form-label">摘要方式<small>本地抽取零 Token；模型摘要更连贯但消耗用量。切换只影响之后生成的摘要，聊天引擎真实消费此设置。</small></span>
          <div className="segmented" data-testid="p14-summary-mode">
            {([["local", "本地抽取"], ["llm", "模型摘要"]] as const).map(([v, label]) => (
              <button key={v} type="button" className={`segmented__item ${(values[SETTING_KEYS.summaryMode] || "local") === v ? "is-active" : ""}`}
                aria-pressed={(values[SETTING_KEYS.summaryMode] || "local") === v}
                onClick={() => set(SETTING_KEYS.summaryMode, v)}>{label}</button>
            ))}
          </div>
        </div>

        <h3 className="section-title" data-testid="p14-fold-notify">{"通知与声音"}</h3>
        <div className="detail-actions detail-actions--switches">
          <label className="switch-row" data-testid="p14-notify">
            <span>新消息提示<small>App 内播放提示音；系统通知栏推送受系统权限约束</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.notifyEnabled, true)}
              onChange={(e) => {
                set(SETTING_KEYS.notifyEnabled, e.target.checked ? "1" : "0");
                if (e.target.checked) {
                  void appApi.notifyRequest().then((r) => setNotifyGranted(r.granted)).catch(() => undefined);
                }
              }}
            />
          </label>
          <div className="form-field">
            <span className="form-label">通知提示音<small>选择存入 settings（notify.sound_choice）；「无声」同步关闭 App 内提示音。试听按所选音色合成；新消息实际播放仍为默认提示音文件，系统通知音由系统渠道决定。</small></span>
            <div className="segmented" data-testid="p14-notify-sound">
              {([["dingdong", "叮咚"], ["muyu", "木鱼"], ["fengling", "风铃"], ["silent", "无声（仅振动）"]] as const).map(([v, label]) => (
                <button key={v} type="button" className={`segmented__item ${(values["notify.sound_choice"] || "dingdong") === v ? "is-active" : ""}`}
                  aria-pressed={(values["notify.sound_choice"] || "dingdong") === v}
                  onClick={() => { set("notify.sound_choice", v); set(SETTING_KEYS.notifySound, v === "silent" ? "0" : "1"); }}>{label}</button>
              ))}
            </div>
          </div>
          <label className="switch-row" data-testid="p14-notify-vibrate">
            <span>振动<small>存入 settings（notify.vibrate）；试听时立即振动验证，新消息振动待系统通知渠道接线。</small></span>
            <input type="checkbox" checked={toggle("notify.vibrate", true)}
              onChange={(e) => { set("notify.vibrate", e.target.checked ? "1" : "0"); if (e.target.checked) navigator.vibrate?.(60); }} />
          </label>
        </div>
        <div className="detail-actions">
          <button
            type="button"
            className="ghost-button"
            data-testid="p14-notify-preview"
            onClick={async () => {
              if (toggle("notify.vibrate", true)) navigator.vibrate?.(60);
              const choice = values["notify.sound_choice"] || "dingdong";
              if (choice === "silent") { setToast("无声（仅振动）"); return; }
              try {
                const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
                if (Ctx) {
                  const ctx = new Ctx(); const o = ctx.createOscillator(); const g = ctx.createGain();
                  o.frequency.value = choice === "muyu" ? 220 : choice === "fengling" ? 1560 : 880;
                  g.gain.setValueAtTime(0.15, ctx.currentTime);
                  g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
                  o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.5);
                  return;
                }
              } catch { /* 回退默认提示音文件 */ }
              const ok = await playNotifySound();
              if (!ok) setToast("提示音文件缺失或系统静音");
            }}
          >
            试听提示音
          </button>
          <div className="switch-row" data-testid="p14-notify-permission">
            <span>
              系统通知权限：
              {notifyGranted == null ? "未知" : notifyGranted ? "已授予" : "未授予（回复到达时仅 App 内提示）"}
            </span>
            {notifyGranted === false ? (
              <button
                type="button"
                className="ghost-button"
                data-testid="p14-notify-permission-request"
                onClick={() => {
                  void appApi
                    .notifyRequest()
                    .then((r) => {
                      setNotifyGranted(r.granted);
                      if (!r.granted && r.requested) setToast("请在系统弹窗中允许通知");
                    })
                    .catch(() => setToast("申请通知权限失败，请到系统设置里开启"));
                }}
              >
                申请通知权限
              </button>
            ) : null}
          </div>
        </div>
        <div className="form-field">
          <span className="form-label">免打扰时段（到点不响提示音；单朋友「免打扰」只压该朋友的未读角标）</span>
          <div className="inline-row">
            <input
              className="text-input"
              type="time"
              value={values[SETTING_KEYS.notifyQuietStart] || "22:00"}
              data-testid="p14-quiet-start"
              onChange={(e) => set(SETTING_KEYS.notifyQuietStart, e.target.value)}
            />
            <span>至</span>
            <input
              className="text-input"
              type="time"
              value={values[SETTING_KEYS.notifyQuietEnd] || "08:00"}
              data-testid="p14-quiet-end"
              onChange={(e) => set(SETTING_KEYS.notifyQuietEnd, e.target.value)}
            />
          </div>
        </div>


        <h3 className="section-title" data-testid="p14-fold-tts">{"朗读语音"}</h3>
        <div className="form-field">
          <span className="form-label">朗读音色<small>存入 settings（tts.voice）；试听按所选音调合成，聊天朗读目前消费语速，音色待朗读接线后生效。</small></span>
          <div className="segmented" data-testid="p14-tts-voice">
            {([["default", "默认"], ["warm", "温和"], ["bright", "清亮"]] as const).map(([v, label]) => (
              <button key={v} type="button" className={`segmented__item ${(values["tts.voice"] || "default") === v ? "is-active" : ""}`}
                aria-pressed={(values["tts.voice"] || "default") === v}
                onClick={() => set("tts.voice", v)}>{label}</button>
            ))}
          </div>
          <button type="button" className="ghost-button ghost-button--sm" data-testid="p14-tts-preview"
            onClick={() => {
              const synth = window.speechSynthesis;
              if (!synth) { setToast("当前设备不支持朗读试听"); return; }
              const u = new SpeechSynthesisUtterance("絮语，朗读试听。");
              u.rate = Number(values[SETTING_KEYS.ttsRate] || 1);
              u.pitch = values["tts.voice"] === "warm" ? 0.8 : values["tts.voice"] === "bright" ? 1.3 : 1;
              synth.cancel(); synth.speak(u);
            }}>试听</button>
        </div>
        <label className="form-field">
          <span className="form-label">朗读语速（长按气泡「朗读」使用系统 TTS）</span>
          <input
            type="range"
            min={50}
            max={200}
            step={10}
            value={Number(values[SETTING_KEYS.ttsRate] || 1) * 100}
            data-testid="p14-tts-rate"
            onChange={(e) => set(SETTING_KEYS.ttsRate, String(Number(e.target.value) / 100))}
          />
          <span className="form-label">{Number(values[SETTING_KEYS.ttsRate] || 1) * 100}%</span>
        </label>
        <p className="placeholder-note" data-testid="p14-tts-note">
          基础音色来自系统 TTS；语音输入在聊天页麦克风按钮。
        </p>


        <h3 className="section-title" data-testid="p14-fold-lock">{"隐私与数据"}</h3>
        <div className="detail-actions detail-actions--switches">
          <label className="switch-row" data-testid="p14-lock">
            <span>应用锁<small>使用系统指纹 / PIN 验证，不自设密码</small></span>
            <input
              type="checkbox"
              checked={toggle(SETTING_KEYS.lockEnabled, false)}
              onChange={(e) => setLock(SETTING_KEYS.lockEnabled, e.target.checked ? "1" : "0")}
            />
          </label>
        </div>
        <div className="form-field">
          <span className="form-label">锁定时机</span>
          <div className="segmented" data-testid="p14-lock-timing">
            {(
              [
                ["cold", "仅冷启动"],
                ["background", "切后台即锁"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={`segmented__item ${(values[SETTING_KEYS.lockTiming] || "cold") === v ? "is-active" : ""}`}
                aria-pressed={(values[SETTING_KEYS.lockTiming] || "cold") === v}
                disabled={!toggle(SETTING_KEYS.lockEnabled, false)}
                onClick={() => setLock(SETTING_KEYS.lockTiming, v)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>


        <div className="form-field">
          <span className="form-label">语言<small>存入 settings（app.language）；当前界面文案为简体中文，选择先保存，待多语言文案接线后生效。</small></span>
          <div className="segmented" data-testid="p14-language">
            {([["system", "跟随系统"], ["zh-CN", "简体中文"], ["en", "English"]] as const).map(([v, label]) => (
              <button key={v} type="button" className={`segmented__item ${(values["app.language"] || "system") === v ? "is-active" : ""}`}
                aria-pressed={(values["app.language"] || "system") === v}
                onClick={() => set("app.language", v)}>{label}</button>
            ))}
          </div>
        </div>

        <h3 className="section-title">外观与关于</h3>
        <p className="hint-line">主题外观、模型服务、插件中心、关于与检查更新见上方「通用」入口；数据备份见「通用 · 数据备份」。</p>

        <h3 className="section-title" data-testid="p14-fold-danger">{"危险区"}</h3>
        <div className="provider-row" data-testid="p14-clear-cache">
          <span className="provider-row__text">
            <span className="provider-row__name">清除缓存</span>
            <span className="provider-row__meta">图片与临时文件，不动聊天记录{cacheBytes != null ? ` · 当前约 ${(cacheBytes / 1024 / 1024).toFixed(1)} MB` : ""}</span>
          </span>
          <button type="button" className="ghost-button ghost-button--sm" data-testid="p14-clear-cache-btn"
            onClick={async () => {
              try {
                if ("caches" in window) { const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); }
                sessionStorage.clear();
                localStorage.removeItem("xuyu.plugins.registryCache");
                await measureCache();
                setToast("缓存已清除，聊天记录未受影响");
              } catch { setToast("清除缓存失败，请稍后重试"); }
            }}>清除</button>
        </div>
        <div className="notice-card notice-card--warn" data-testid="p14-danger">
          <Icon name="circle-alert" size={16} />
          <span>
            清空全部数据：删除朋友与人设、聊天记录、动态与图片、统计与全部设置（含模型服务配置与密钥）、
            已装插件目录与页面本地状态；清空后内置示例朋友会重新预置。不可恢复；请先用「数据备份」导出。
          </span>
          <button
            type="button"
            className="danger-button danger-button--sm"
            data-testid="p14-wipe"
            onClick={() => setConfirmWipe(true)}
          >
            清空全部数据
          </button>
        </div>
      </div>

      {toast ? (
        <div className="toast" role="status" data-testid="p14-toast">
          {toast}
        </div>
      ) : null}

      {confirmWipe ? (
        <Sheet onClose={() => setConfirmWipe(false)} testId="p14-wipe-dialog" closeOnMask={false} title={<>清空全部数据？</>}>
            <p className="form-error">
              将删除全部朋友、聊天记录、动态图片、统计与设置，且不可恢复。请确认已备份重要数据。
            </p>
            <label className="switch-row">
              <span>我已了解清空范围，且此操作不可恢复</span>
              <input type="checkbox" checked={wipeAck} onChange={(e) => setWipeAck(e.target.checked)} />
            </label>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={wiping} onClick={() => setConfirmWipe(false)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={!wipeAck || wiping}
                data-testid="p14-wipe-confirm"
                onClick={async () => {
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
                    setToast("已清空全部数据，应用回到首次使用状态");
                  } catch (e) {
                    setToast(String(e));
                  } finally {
                    setWiping(false);
                  }
                }}
              >
                {wiping ? "清空中…" : "确认清空"}
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}
