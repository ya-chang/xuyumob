// 通知声音统一口径（补齐轮 B）：提示音合成 / 振动 / 朗读音色。
// 设置页试听与聊天页新消息、气泡朗读共用同一实现，所选即所听，不再各写一份。
// 提示音用 WebAudio 合成（不依赖音频文件）；合成不可用时回退默认提示音文件。
import { claimVoice } from "./voice-bus";
import { playNotifySound } from "./api";

// 1.0.14：提示音总开关（notify.sound，默认关）与音色分离；音色不再含「无声」
// 旧值 silent 在此归一为叮咚——旧版选无声时总开关已被写成关，沉默由总开关保留。
export type SoundChoice = "dingdong" | "muyu" | "fengling";
export type TtsVoice = "default" | "warm" | "bright";

export function normalizeSoundChoice(v: string | null | undefined): SoundChoice {
  return v === "muyu" || v === "fengling" ? v : "dingdong";
}

export function normalizeTtsVoice(v: string | null | undefined): TtsVoice {
  return v === "warm" || v === "bright" ? v : "default";
}

// 复用单个 AudioContext：每次新建在 Android WebView 上有数量上限且首音延迟大。
let sharedCtx: AudioContext | null = null;
function audioCtx(): AudioContext | null {
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    if (!sharedCtx || sharedCtx.state === "closed") sharedCtx = new Ctx();
    if (sharedCtx.state === "suspended") void sharedCtx.resume().catch(() => undefined);
    return sharedCtx;
  } catch {
    return null;
  }
}

interface Tone {
  freq: number;
  /** 相对起始的偏移（秒）。 */
  at: number;
  dur: number;
  type: OscillatorType;
  gain: number;
  /** 滑音终点频率（木鱼敲击的下沉感）。 */
  glideTo?: number;
}

// 三种音色各有可辨识的合成配方，而非只换一个频率：
// 叮咚=双音下行门铃；木鱼=短促低频敲击（滑音下沉+快衰减）；风铃=高频多音错落长衰减。
const RECIPES: Record<SoundChoice, Tone[]> = {
  dingdong: [
    { freq: 784, at: 0, dur: 0.45, type: "sine", gain: 0.16 },
    { freq: 587, at: 0.18, dur: 0.6, type: "sine", gain: 0.16 },
  ],
  muyu: [
    { freq: 320, at: 0, dur: 0.14, type: "sine", gain: 0.28, glideTo: 140 },
    { freq: 320, at: 0.22, dur: 0.14, type: "sine", gain: 0.22, glideTo: 140 },
  ],
  fengling: [
    { freq: 1568, at: 0, dur: 0.9, type: "sine", gain: 0.1 },
    { freq: 2093, at: 0.09, dur: 0.85, type: "sine", gain: 0.08 },
    { freq: 2637, at: 0.2, dur: 0.8, type: "sine", gain: 0.06 },
    { freq: 1865, at: 0.34, dur: 0.7, type: "sine", gain: 0.05 },
  ],
};

/**
 * 按所选音色播放提示音。是否播放由调用方先判总开关（notify.sound，默认关），
 * 本函数被调用即出声。合成失败/无 AudioContext 时回退默认提示音文件；返回是否已出声。
 */
export async function playChoiceSound(choice: SoundChoice): Promise<boolean> {
  const ctx = audioCtx();
  if (ctx) {
    try {
      const start = ctx.currentTime + 0.01;
      for (const tone of RECIPES[choice]) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = tone.type;
        osc.frequency.setValueAtTime(tone.freq, start + tone.at);
        if (tone.glideTo) {
          osc.frequency.exponentialRampToValueAtTime(tone.glideTo, start + tone.at + tone.dur);
        }
        gain.gain.setValueAtTime(tone.gain, start + tone.at);
        gain.gain.exponentialRampToValueAtTime(0.001, start + tone.at + tone.dur);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start + tone.at);
        osc.stop(start + tone.at + tone.dur + 0.02);
      }
      return true;
    } catch {
      /* 落到文件回退 */
    }
  }
  return playNotifySound();
}

/** 振动开关消费点：enabled 才振动；设备不支持返回 false。 */
export function vibrateIfEnabled(enabled: boolean, pattern: number | number[] = 60): boolean {
  if (!enabled) return false;
  try {
    return navigator.vibrate?.(pattern) ?? false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 朗读音色：pitch 为主口径，系统 voice 列表里有可辨识的低沉/清亮声音时优先选它。
// ---------------------------------------------------------------------------

export function ttsPitch(voice: TtsVoice): number {
  return voice === "warm" ? 0.8 : voice === "bright" ? 1.3 : 1;
}

const WARM_HINTS = ["male", "man", "男", "低沉", "deep", "warm", "bass", "云希", "云扬", "kangkang", "david", "george"];
const BRIGHT_HINTS = ["female", "woman", "女", "清亮", "bright", "clear", "晓晓", "晓伊", "xiaoxiao", "xiaoyi", "zira", "samantha"];

/** 在系统 voice 中尽量挑匹配音色：先限同语言（lang 前缀），再按名称提示词匹配；挑不到返回 null（只靠 pitch）。 */
export function pickTtsVoice(
  voice: TtsVoice,
  voices: readonly SpeechSynthesisVoice[],
  lang = "zh-CN",
): SpeechSynthesisVoice | null {
  if (voice === "default" || voices.length === 0) return null;
  const hints = voice === "warm" ? WARM_HINTS : BRIGHT_HINTS;
  const prefix = lang.slice(0, 2).toLowerCase();
  const sameLang = voices.filter((v) => v.lang?.toLowerCase().startsWith(prefix));
  const pool = sameLang.length > 0 ? sameLang : [...voices];
  return (
    pool.find((v) => {
      const name = v.name.toLowerCase();
      return hints.some((h) => name.includes(h));
    }) ?? null
  );
}

/**
 * 统一朗读：语速钳制 0.5–2，音色决定 pitch + 尽量匹配的系统 voice。
 * 设备不支持 TTS 返回 false（调用方提示）。设置页试听与聊天页朗读共用。
 */
export function speakWithVoice(
  text: string,
  opts: { rate?: number; voice?: TtsVoice; lang?: string; onEnd?: () => void } = {},
): boolean {
  try {
    const synth = (globalThis as unknown as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") return false;
    const voice = opts.voice ?? "default";
    const lang = opts.lang ?? "zh-CN";
    synth.cancel();
    // 批次C-30：朗读与语音气泡互斥，新朗读停旧语音；结束释放总线
    const release = claimVoice("tts", () => { try { synth.cancel(); } catch { /* ignore */ } opts.onEnd?.(); });
    const u = new SpeechSynthesisUtterance(text);
    u.onend = () => { release(); opts.onEnd?.(); };
    u.onerror = () => { release(); opts.onEnd?.(); };
    u.lang = lang;
    u.rate = Math.min(2, Math.max(0.5, opts.rate ?? 1));
    u.pitch = ttsPitch(voice);
    const picked = pickTtsVoice(voice, synth.getVoices?.() ?? [], lang);
    if (picked) u.voice = picked;
    synth.speak(u);
    return true;
  } catch {
    return false;
  }
}
