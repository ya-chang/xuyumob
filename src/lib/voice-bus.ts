/**
 * 批次C-30 多语音互斥：全 App 同时只播一条（语音气泡 / 朗读 TTS 共用一根总线）。
 * 新播放先停旧的；朗读可停（stopAllVoice 含 speechSynthesis.cancel）。
 * 纯前端单例，不进备份、不跨角色传数据——只管「谁在响」。
 */
type Stopper = () => void;
let current: { id: string; stop: Stopper } | null = null;

/** 登记一条正在播放的语音，停掉上一条。返回注销函数（自然结束/卸载时调用）。 */
export function claimVoice(id: string, stop: Stopper): () => void {
  if (current && current.id !== id) {
    try { current.stop(); } catch { /* 旧实例已失效不挡新播放 */ }
  }
  current = { id, stop };
  return () => { if (current?.id === id) current = null; };
}

export function stopVoice(id?: string): void {
  if (!current) return;
  if (id && current.id !== id) return;
  const c = current;
  current = null;
  try { c.stop(); } catch { /* ignore */ }
}

/** 停全部：语音气泡 + 系统朗读。离开聊天页/开始录音/新朗读前调用。 */
export function stopAllVoice(): void {
  stopVoice();
  try { window.speechSynthesis?.cancel(); } catch { /* 无 TTS 环境忽略 */ }
}

export function playingVoiceId(): string | null {
  return current?.id ?? null;
}
