// i18n（补齐轮 B）：中英核心文案字典 + useLang。
// 语言来源：settings 表 app.language（system / zh-CN / en）；system 按 navigator.language 解析。
// 切换走广播事件即时生效（不重挂页面）；localStorage 仅作镜像，冷启动先按镜像渲染、
// 再以 settings 表为准回填，避免首帧语言闪烁。镜像不是数据源，备份/恢复仍以 settings 为准。
import { useEffect, useState } from "react";
import { api } from "./api";

export type Lang = "zh" | "en";
/** settings 里存的原始选择：system | zh-CN | en（容忍 zh / en-US 等写法）。 */
export type LangSetting = string;

export const LANGUAGE_KEY = "app.language";
export const LANGUAGE_EVENT = "xuyu:language-changed";
const MIRROR_KEY = "xuyu.app.language";

/** 把原始选择解析成实际语言：显式 zh/en 优先，system/空/未知按系统语言，非中文系统回退英文。 */
export function resolveLang(setting: LangSetting | null | undefined, systemLang?: string): Lang {
  const s = (setting ?? "").trim().toLowerCase();
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("en")) return "en";
  const sys = (systemLang ?? (typeof navigator !== "undefined" ? navigator.language : "") ?? "").toLowerCase();
  return sys.startsWith("zh") ? "zh" : "en";
}

const zh = {
  "settings.title": "设置",
  "settings.saveFailed": "保存失败，已还原上一个值",
  "group.general": "通用",
  "group.chat": "聊天",
  "group.notify": "通知与声音",
  "group.tts": "朗读语音",
  "group.privacy": "隐私",
  "group.language": "语言",
  "group.danger": "危险区",
  "entry.appearance": "主题外观",
  "entry.appearanceMeta": "深色 / 强调色 / 圆滑 / 字号 / 聊天背景",
  "entry.model": "模型服务",
  "entry.modelMeta": "服务商、模型与 Token 预算",
  "entry.backup": "数据备份",
  "entry.backupMeta": "导出与恢复",
  "entry.plugins": "插件中心",
  "entry.pluginsMeta": "安装、启用与权限管理",
  "entry.about": "关于与检查更新",
  "entry.aboutMeta": "版本、隐私与手动更新",
  "chat.showThinking": "显示模型思考",
  "chat.showThinkingHint": "默认关；模型内部推理，非朋友发言，开启后折叠一行",
  "chat.tokenDisplay": "气泡下 Token 显示",
  "chat.tokenDisplayHint": "每轮入 / 出 / 合计；默认关，服务商未返回时不显示",
  "chat.enterSend": "回车发送",
  "chat.enterSendHint": "关闭则回车换行",
  "chat.humanizer": "人味改写",
  "chat.humanizerHint": "默认关闭；开启后对回复做口语化改写",
  "chat.splitPace": "分条回复节奏（打字节奏）",
  "pace.fast": "快",
  "pace.normal": "中",
  "pace.slow": "慢",
  "chat.summaryMode": "摘要方式",
  "chat.summaryModeHint": "本地抽取零 Token；模型摘要更连贯但消耗用量。切换只影响之后生成的摘要。",
  "chat.memoryTokenBudget": "记忆注入上限",
  "chat.memoryTokenBudgetHint": "每轮带上的记忆三层（核心锚点 / 活跃上下文 / 临时状态）上限，只算记忆三层；人设、世界书、提示词包、最近对话与摘要不占。调大记得更多，但每轮耗 Token 也更多。默认 600，范围 200–2000。",
  "chat.summaryTokenBudget": "摘要注入上限",
  "chat.summaryTokenBudgetHint": "每轮带上的对话摘要上限，不占记忆三层预算。调大记得住更久以前的话题，但每轮耗 Token 也更多；调到 0 则不带摘要、最省 Token。默认 200，范围 0–1000。",
  "chat.recentRounds": "最近对话轮数",
  "chat.recentRoundsHint": "每轮把最近多少轮对话（一问一答算一轮）原样带给模型。调大更记得住上文，但每轮输入耗 Token 更多；调小省 Token，更早的内容靠摘要与记忆补。朋友单独设置的「历史携带轮数」优先于这里。默认 15，范围 5–100。",
  "summary.local": "本地抽取",
  "summary.llm": "模型摘要",
  "notify.enabled": "新消息提示",
  "notify.enabledHint": "App 内播放提示音；系统通知栏推送受系统权限约束",
  "notify.sound": "通知提示音",
  "notify.soundHint": "新消息与试听都按所选音色播放；选「无声」则只振动。系统通知栏的声音由系统决定。",
  "sound.dingdong": "叮咚",
  "sound.muyu": "木鱼",
  "sound.fengling": "风铃",
  "sound.silent": "无声（仅振动）",
  "notify.vibrate": "振动",
  "notify.vibrateHint": "新消息到达时振动提醒（免打扰时段内不振动）",
  "notify.preview": "试听提示音",
  "notify.previewSilent": "无声（仅振动）",
  "notify.previewFailed": "提示音播放失败，请检查系统音量",
  "notify.permission": "系统通知权限：",
  "notify.permissionUnknown": "未知",
  "notify.permissionGranted": "已授予",
  "notify.permissionDenied": "未授予（回复到达时仅 App 内提示）",
  "notify.permissionRequest": "申请通知权限",
  "notify.permissionAskInDialog": "请在系统弹窗中允许通知",
  "notify.permissionFailed": "申请通知权限失败，请到系统设置里开启",
  "notify.quiet": "免打扰时段（到点不响提示音；单朋友「免打扰」只压该朋友的未读角标）",
  "notify.quietTo": "至",
  "tts.voice": "朗读音色",
  "tts.voiceHint": "聊天里长按气泡「朗读」与这里的试听都按所选音色；音色来自系统语音，设备没有对应声音时只调整音调。",
  "tts.default": "默认",
  "tts.warm": "温和",
  "tts.bright": "清亮",
  "tts.preview": "试听",
  "tts.sample": "絮语，朗读试听。",
  "tts.unsupported": "当前设备不支持朗读试听",
  "tts.rate": "朗读语速（长按气泡「朗读」使用系统语音）",
  "tts.note": "基础音色来自系统语音；语音输入在聊天页麦克风按钮。",
  "privacy.lock": "应用锁",
  "privacy.lockHint": "使用系统指纹 / PIN 验证，不自设密码",
  "privacy.lockTiming": "锁定时机",
  "lock.immediate": "离开即锁",
  "lock.1m": "1 分钟后",
  "lock.5m": "5 分钟后",
  "lock.preview": "预览锁屏",
  "lock.disableAuth": "关闭应用锁需验证身份",
  "lock.disableCancelled": "验证未完成，应用锁保持开启",
  "lock.relaxAuth": "放宽锁定时机需验证身份",
  "lock.relaxCancelled": "验证未完成，锁定时机保持不变",
  "language.label": "语言",
  "language.hint": "切换立即生效；目前设置页与底栏提供中英双语，其余页面会陆续补齐。",
  "language.system": "跟随系统",
  "language.zh": "简体中文",
  "language.en": "English",
  "danger.clearCache": "清除缓存",
  "danger.clearCacheMeta": "图片与临时文件，不动聊天记录",
  "danger.cacheAmount": "可清除约 {size}",
  "danger.cacheEmpty": "暂无可清除的缓存",
  "danger.clear": "清除",
  "danger.cleared": "缓存已清除，聊天记录未受影响",
  "danger.clearFailed": "清除缓存失败，请稍后重试",
  "danger.wipeHint": "清空全部数据：删除朋友与人设、聊天记录、动态与图片、统计与全部设置（含模型服务配置与密钥）、已装插件目录与页面本地状态；清空后内置示例朋友会重新预置。不可恢复；请先用「数据备份」导出。",
  "danger.wipe": "清空全部数据",
  "danger.wipeTitle": "清空全部数据？",
  "danger.wipeBody": "将删除全部朋友、聊天记录、动态图片、统计与设置，且不可恢复。请确认已备份重要数据。",
  "danger.wipeAck": "我已了解清空范围，且此操作不可恢复",
  "danger.cancel": "取消",
  "danger.wipeConfirm": "确认清空",
  "danger.wiping": "清空中…",
  "danger.wiped": "已清空全部数据，应用回到首次使用状态",
  "tab.messages": "消息",
  "tab.contacts": "通讯录",
  "tab.moments": "动态",
  "tab.me": "我的",
  "tab.nav": "主导航",
  "tab.unread": "{label}，{n} 条未读",
  "tab.newMoments": "{label}，有新动态",
} as const;

export type I18nKey = keyof typeof zh;

const en: Record<I18nKey, string> = {
  "settings.title": "Settings",
  "settings.saveFailed": "Couldn't save; restored the previous value",
  "group.general": "General",
  "group.chat": "Chat",
  "group.notify": "Notifications & sound",
  "group.tts": "Read aloud",
  "group.privacy": "Privacy",
  "group.language": "Language",
  "group.danger": "Danger zone",
  "entry.appearance": "Appearance",
  "entry.appearanceMeta": "Dark mode / accent / roundness / text size / chat background",
  "entry.model": "Model service",
  "entry.modelMeta": "Providers, models and token budget",
  "entry.backup": "Data backup",
  "entry.backupMeta": "Export and restore",
  "entry.plugins": "Plugin center",
  "entry.pluginsMeta": "Install, enable and manage permissions",
  "entry.about": "About & updates",
  "entry.aboutMeta": "Version, privacy and manual updates",
  "chat.showThinking": "Show model thinking",
  "chat.showThinkingHint": "Off by default; the model's internal reasoning, not your friend speaking, shown folded",
  "chat.tokenDisplay": "Token usage under bubbles",
  "chat.tokenDisplayHint": "In / out / total per turn; off by default, hidden when the provider doesn't report it",
  "chat.enterSend": "Enter to send",
  "chat.enterSendHint": "When off, Enter inserts a new line",
  "chat.humanizer": "Humanize replies",
  "chat.humanizerHint": "Off by default; rewrites replies to sound more casual",
  "chat.splitPace": "Split-reply pace (typing rhythm)",
  "pace.fast": "Fast",
  "pace.normal": "Medium",
  "pace.slow": "Slow",
  "chat.summaryMode": "Summary method",
  "chat.summaryModeHint": "Local extraction uses no tokens; model summaries read better but cost usage. Only affects summaries made after switching.",
  "chat.memoryTokenBudget": "Memory injection limit",
  "chat.memoryTokenBudgetHint": "Per-turn cap for the three memory layers (core anchors / active context / temporary state) only; persona, lorebook, prompt packs, recent chat and summaries don't count against it. Higher remembers more but costs more tokens every turn. Default 600, range 200–2000.",
  "chat.summaryTokenBudget": "Summary injection limit",
  "chat.summaryTokenBudgetHint": "Per-turn cap for the conversation summary, separate from the memory budget. Higher keeps older topics in view but costs more tokens every turn; 0 sends no summary and saves the most. Default 200, range 0–1000.",
  "chat.recentRounds": "Recent chat rounds",
  "chat.recentRoundsHint": "How many recent rounds (one question + one reply) are sent verbatim each turn. Higher remembers more context but costs more input tokens every turn; lower saves tokens and leans on summaries and memory. A friend's own carry-rounds setting overrides this. Default 15, range 5–100.",
  "summary.local": "Local",
  "summary.llm": "Model",
  "notify.enabled": "New-message alerts",
  "notify.enabledHint": "Plays a sound in the app; system notifications depend on system permission",
  "notify.sound": "Notification sound",
  "notify.soundHint": "New messages and the preview use the selected sound; “Silent” vibrates only. The system notification sound is up to the system.",
  "sound.dingdong": "Ding-dong",
  "sound.muyu": "Wooden fish",
  "sound.fengling": "Wind chime",
  "sound.silent": "Silent (vibrate only)",
  "notify.vibrate": "Vibration",
  "notify.vibrateHint": "Vibrates when a new message arrives (not during quiet hours)",
  "notify.preview": "Preview sound",
  "notify.previewSilent": "Silent (vibrate only)",
  "notify.previewFailed": "Couldn't play the sound; check the system volume",
  "notify.permission": "System notification permission: ",
  "notify.permissionUnknown": "Unknown",
  "notify.permissionGranted": "Granted",
  "notify.permissionDenied": "Not granted (in-app alerts only)",
  "notify.permissionRequest": "Request permission",
  "notify.permissionAskInDialog": "Please allow notifications in the system dialog",
  "notify.permissionFailed": "Couldn't request permission; enable it in system settings",
  "notify.quiet": "Quiet hours (no sound then; per-friend mute only hides that friend's unread badge)",
  "notify.quietTo": "to",
  "tts.voice": "Reading voice",
  "tts.voiceHint": "Long-press “Read aloud” in chat and the preview here use this voice; voices come from the system, and if none matches, only the pitch changes.",
  "tts.default": "Default",
  "tts.warm": "Warm",
  "tts.bright": "Bright",
  "tts.preview": "Preview",
  "tts.sample": "Xuyu, reading preview.",
  "tts.unsupported": "This device doesn't support reading preview",
  "tts.rate": "Reading speed (long-press a bubble to read aloud with the system voice)",
  "tts.note": "Base voices come from the system; voice input is the microphone button in chat.",
  "privacy.lock": "App lock",
  "privacy.lockHint": "Uses system fingerprint / PIN; no separate password",
  "privacy.lockTiming": "When to lock",
  "lock.immediate": "Lock immediately",
  "lock.1m": "After 1 min",
  "lock.5m": "After 5 min",
  "lock.preview": "Preview lock screen",
  "lock.disableAuth": "Verify your identity to turn off app lock",
  "lock.disableCancelled": "Verification incomplete; app lock stays on",
  "lock.relaxAuth": "Verify your identity to relax the lock timing",
  "lock.relaxCancelled": "Verification incomplete; lock timing unchanged",
  "language.label": "Language",
  "language.hint": "Applies immediately; Settings and the tab bar are bilingual for now, other pages will follow.",
  "language.system": "System",
  "language.zh": "简体中文",
  "language.en": "English",
  "danger.clearCache": "Clear cache",
  "danger.clearCacheMeta": "Images and temporary files; chat history untouched",
  "danger.cacheAmount": "about {size} can be cleared",
  "danger.cacheEmpty": "No cache to clear",
  "danger.clear": "Clear",
  "danger.cleared": "Cache cleared; chat history untouched",
  "danger.clearFailed": "Couldn't clear the cache; try again later",
  "danger.wipeHint": "Erase everything: friends and personas, chat history, moments and images, stats and all settings (including model service config and keys), installed plugins and local page state. Built-in sample friends are re-seeded afterwards. This can't be undone; export a backup first.",
  "danger.wipe": "Erase all data",
  "danger.wipeTitle": "Erase all data?",
  "danger.wipeBody": "All friends, chat history, moment images, stats and settings will be deleted and can't be recovered. Make sure important data is backed up.",
  "danger.wipeAck": "I understand the scope and that this can't be undone",
  "danger.cancel": "Cancel",
  "danger.wipeConfirm": "Erase everything",
  "danger.wiping": "Erasing…",
  "danger.wiped": "All data erased; the app is back to first-run state",
  "tab.messages": "Messages",
  "tab.contacts": "Contacts",
  "tab.moments": "Moments",
  "tab.me": "Me",
  "tab.nav": "Main navigation",
  "tab.unread": "{label}, {n} unread",
  "tab.newMoments": "{label}, new moments",
};

export const STRINGS: Record<Lang, Record<I18nKey, string>> = { zh, en };

export function translate(lang: Lang, key: I18nKey, vars?: Record<string, string | number>): string {
  let s = STRINGS[lang][key] ?? zh[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  }
  return s;
}

function readMirror(): LangSetting | null {
  try {
    return localStorage.getItem(MIRROR_KEY);
  } catch {
    return null;
  }
}

// 广播代次：settings 异步回填时若期间已有更新的广播，旧回填不得覆盖新选择。
let broadcastGen = 0;
/** settings 回填的在途共享请求：多个 useLang 消费者同时挂载只发一次 settingGet。 */
let settingInflight: Promise<string | null> | null = null;
function loadLanguageSetting(): Promise<string | null> {
  if (!settingInflight) {
    const p = Promise.resolve().then(() => api.settingGet(LANGUAGE_KEY));
    settingInflight = p;
    void p.catch(() => undefined).finally(() => {
      if (settingInflight === p) settingInflight = null;
    });
  }
  return settingInflight;
}

/** 切换语言：写镜像 + 广播，订阅方（设置页/底栏）立即重渲染。落库由调用方走 settings。 */
export function broadcastLanguage(setting: LangSetting): void {
  broadcastGen += 1;
  settingInflight = null;
  try {
    localStorage.setItem(MIRROR_KEY, setting);
  } catch {
    /* 镜像写失败只影响冷启动首帧，不阻塞切换 */
  }
  try {
    window.dispatchEvent(new CustomEvent<LangSetting>(LANGUAGE_EVENT, { detail: setting }));
  } catch {
    /* 无 window（测试环境）忽略 */
  }
}

export interface UseLang {
  lang: Lang;
  /** 原始选择（system/zh-CN/en），分段控件高亮用。 */
  setting: LangSetting;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

export function useLang(): UseLang {
  const [setting, setSetting] = useState<LangSetting>(() => readMirror() ?? "system");

  useEffect(() => {
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<LangSetting>).detail;
      if (typeof detail === "string") setSetting(detail);
    };
    window.addEventListener(LANGUAGE_EVENT, onChange);
    // 以 settings 表为准回填（镜像可能来自备份恢复前的旧值）。
    const genAtMount = broadcastGen;
    let alive = true;
    loadLanguageSetting()
      .then((v) => {
        if (!alive || broadcastGen !== genAtMount) return;
        const next = v ?? "system";
        setSetting(next);
        try {
          localStorage.setItem(MIRROR_KEY, next);
        } catch {
          /* ignore */
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      window.removeEventListener(LANGUAGE_EVENT, onChange);
    };
  }, []);

  const lang = resolveLang(setting);
  useEffect(() => {
    try {
      document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    } catch {
      /* ignore */
    }
  }, [lang]);

  return { lang, setting, t: (key, vars) => translate(lang, key, vars) };
}
