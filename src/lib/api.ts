// Tauri 命令封装层：前端只经这里与 Rust 通信（不直连模型 API / 数据库 / Key 明文）。
import { invoke } from "@tauri-apps/api/core";

export interface SecretStatus {
  keyRef: string;
  exists: boolean;
  masked: string | null;
  backend: string;
}

export interface LastTest {
  ok: boolean;
  latencyMs: number;
  atMs: number;
  errorKind: string | null;
  errorDetail: string | null;
  modelCount: number;
}

export interface ProviderView {
  id: string;
  name: string;
  presetId: string | null;
  baseUrl: string;
  keyStatus: SecretStatus;
  model: string | null;
  contextWindow: number | null;
  enabled: boolean;
  sortOrder: number;
  allowPrivateHttp: boolean;
  lastTest: LastTest | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderInput {
  id?: string | null;
  name: string;
  presetId?: string | null;
  baseUrl: string;
  model?: string | null;
  contextWindow?: number | null;
  enabled?: boolean;
  sortOrder?: number;
  allowPrivateHttp?: boolean;
  /** 一次性写入的 Key 明文（只进 Rust/Keystore，永不回读）；"" 表示清除。 */
  apiKey?: string | null;
}

export interface ModelInfo {
  id: string;
  contextWindow: number | null;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  errorKind: string | null;
  errorDetail: string | null;
  models: ModelInfo[];
}

export interface FriendBrief {
  id: string;
  name: string;
  remark: string | null;
}

// ---- M1-C 朋友资料（P07/P08/P06-min） ----

export interface PersonaFields {
  personality: string;
  background: string;
  speaking: string;
  relation: string;
  bottomLine: string;
}

export interface SamplingInput {
  temperature: number | null;
  topP: number | null;
  presencePenalty: number | null;
  frequencyPenalty: number | null;
  maxReplyTokens: number | null;
}

export interface PersonaInput {
  /** "structured" | "text" */
  mode: string;
  fields: PersonaFields;
  text: string;
  greeting: string;
  examples: string;
  systemPromptOverride: string;
  sampling: SamplingInput | null;
}

export interface ScheduleInput {
  start: string;
  end: string;
}

export interface LorebookInput {
  id: string | null;
  title: string;
  keywords: string[];
  content: string;
  enabled: boolean;
  constant: boolean;
}

export interface FriendInput {
  id?: string | null;
  name: string;
  remark?: string | null;
  /** 小图 data URL（本地库内文本，不含任何密钥） */
  avatar?: string | null;
  cover?: string | null;
  signature?: string | null;
  gender?: string | null;
  age?: number | null;
  birthday?: string | null;
  region?: string | null;
  tags: string[];
  groupName?: string | null;
  persona: PersonaInput;
  schedule: ScheduleInput;
}

/** Rust 侧 FriendFull：tags/persona/schedule 是 JSON 原文，这里做水合。 */
interface FriendFullRaw {
  id: string;
  name: string;
  remark: string | null;
  avatarPath: string | null;
  coverPath: string | null;
  signature: string | null;
  gender: string | null;
  age: number | null;
  birthday: string | null;
  region: string | null;
  tags: string;
  groupName: string | null;
  persona: string;
  schedule: string;
  modelBinding: string | null;
  isPinned: boolean;
  isMuted: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface FriendFull {
  id: string;
  name: string;
  remark: string | null;
  avatarPath: string | null;
  coverPath: string | null;
  signature: string | null;
  gender: string | null;
  age: number | null;
  birthday: string | null;
  region: string | null;
  tags: string[];
  groupName: string | null;
  persona: PersonaInput;
  schedule: ScheduleInput;
  modelBinding: ModelBinding | null;
  createdAt: number;
  updatedAt: number;
}

export interface ModelBinding {
  providerId: string;
  model: string | null;
  contextWindow: number | null;
}

export interface FriendView {
  full: FriendFull;
  lorebook: LorebookInput[];
  modelBinding: ModelBinding | null;
}

export interface FriendListItem {
  id: string;
  name: string;
  avatar: string | null;
  signature: string | null;
  wakeStart: string;
  wakeEnd: string;
  modelBound: boolean;
}

export interface CharaCard {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMes: string;
  mesExample: string;
  systemPrompt: string;
  tags: string[];
  worldbook: Array<{ title: string; keywords: string[]; content: string; enabled: boolean; constant: boolean }>;
  sourceKind: string;
}

function emptyPersona(): PersonaInput {
  return {
    mode: "structured",
    fields: { personality: "", background: "", speaking: "", relation: "", bottomLine: "" },
    text: "",
    greeting: "",
    examples: "",
    systemPromptOverride: "",
    sampling: null,
  };
}

function emptySchedule(): ScheduleInput {
  return { start: "08:00", end: "22:00" };
}

function safeParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hydrateBinding(raw: string | null): ModelBinding | null {
  if (!raw) return null;
  const v = safeParse<Record<string, unknown>>(raw, {});
  if (!v || typeof v !== "object" || !("providerId" in v) && !("provider_id" in v)) {
    // M0 遗留裸 provider id 容错
    if (raw && !raw.trim().startsWith("{")) return { providerId: raw, model: null, contextWindow: null };
    return null;
  }
  return {
    providerId: String(v.providerId ?? v.provider_id ?? ""),
    model: v.model == null ? null : String(v.model),
    contextWindow: v.contextWindow == null && v.context_window == null ? null : Number(v.contextWindow ?? v.context_window),
  };
}

function hydrateFriend(raw: FriendFullRaw): FriendFull {
  const persona = safeParse<Partial<PersonaInput>>(raw.persona, {});
  return {
    id: raw.id,
    name: raw.name,
    remark: raw.remark,
    avatarPath: raw.avatarPath,
    coverPath: raw.coverPath,
    signature: raw.signature,
    gender: raw.gender,
    age: raw.age,
    birthday: raw.birthday,
    region: raw.region,
    tags: safeParse<string[]>(raw.tags, []),
    groupName: raw.groupName,
    persona: {
      ...emptyPersona(),
      ...persona,
      fields: { ...emptyPersona().fields, ...(persona.fields ?? {}) },
      sampling: persona.sampling ?? null,
    },
    schedule: { ...emptySchedule(), ...safeParse<Partial<ScheduleInput>>(raw.schedule, {}) },
    modelBinding: hydrateBinding(raw.modelBinding),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** 人设粗略 Token 估算（与 Rust rough_tokens 同口径；仅 UI 标注「粗略估算」，T5B 不落库）。 */
export function roughTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (ch.codePointAt(0)! >= 0x2e80) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

export const api = {
  providerList: () => invoke<ProviderView[]>("provider_list"),
  providerSave: (input: ProviderInput) => invoke<ProviderView>("provider_save", { input }),
  providerUsage: (id: string) => invoke<FriendBrief[]>("provider_usage", { id }),
  providerDelete: (id: string) => invoke<void>("provider_delete", { id }),
  providerTest: (id: string) => invoke<TestResult>("provider_test", { id }),
  providerModels: (id: string) => invoke<ModelInfo[]>("provider_models", { id }),
  providerProbe: (baseUrl: string, apiKey: string | null, allowPrivateHttp: boolean) =>
    invoke<TestResult>("provider_probe", { baseUrl, apiKey, allowPrivateHttp }),
  friendBindModel: (friendId: string, bindingJson: string | null) =>
    invoke<void>("friend_bind_model", { friendId, bindingJson }),
  friendsUnbound: () => invoke<FriendBrief[]>("friends_unbound"),
  settingGet: (key: string) => invoke<string | null>("setting_get", { key }),
  settingSet: (key: string, value: string) => invoke<void>("setting_set", { key, value }),

  // ---- M1-C 朋友资料 ----
  friendList: () => invoke<FriendListItem[]>("friend_list"),
  friendGet: async (id: string): Promise<FriendView | null> => {
    const raw = await invoke<{ full: FriendFullRaw; lorebook: LorebookInput[]; modelBinding: unknown } | null>(
      "friend_get",
      { id },
    );
    if (!raw) return null;
    return {
      full: hydrateFriend(raw.full),
      lorebook: raw.lorebook.map((e) => ({ ...e, id: e.id ?? null })),
      modelBinding: hydrateBinding(raw.full.modelBinding),
    };
  },
  friendSave: async (input: FriendInput): Promise<FriendView> => {
    const raw = await invoke<{ full: FriendFullRaw; lorebook: LorebookInput[]; modelBinding: unknown }>(
      "friend_save",
      { input },
    );
    return {
      full: hydrateFriend(raw.full),
      lorebook: raw.lorebook.map((e) => ({ ...e, id: e.id ?? null })),
      modelBinding: hydrateBinding(raw.full.modelBinding),
    };
  },
  friendSaveLorebook: (friendId: string, entries: LorebookInput[]) =>
    invoke<LorebookInput[]>("friend_save_lorebook", { friendId, entries }),
  friendNameExists: (name: string, excludeId?: string | null) =>
    invoke<string | null>("friend_name_exists", { name, excludeId: excludeId ?? null }),
  friendDelete: (id: string) => invoke<number>("friend_delete", { id }),
  charaParse: (fileBase64: string) => invoke<CharaCard>("chara_parse", { fileBase64 }),
};

// ---------------------------------------------------------------------------
// 聊天（M1-D/M1-E）：消息行、发送/停止/重试、usage 与上下文压缩
// ---------------------------------------------------------------------------

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
}

export interface ChatMessageRow {
  id: string;
  friendId: string;
  conversationId: string;
  role: string;
  content: string;
  status: string;
  replyGroupId: string | null;
  usageInput: number | null;
  usageOutput: number | null;
  usageTotal: number | null;
  usageSource: string | null;
  model: string | null;
  meta: string | null;
  createdAt: number;
}

export interface ChatUsageView {
  session: UsageSummary;
  last7Days: UsageSummary;
  last30Days: UsageSummary;
}

export interface ChatInitView {
  friendId: string;
  name: string;
  bound: boolean;
  model: string | null;
  contextWindow: number | null;
  maxOutputTokens: number;
  summaryMode: string;
  showTokenUsage: boolean;
  showThinking: boolean;
  greeting: string | null;
  generating: boolean;
  usage: ChatUsageView;
}

export interface ChatStreamEvent {
  friendId: string;
  chunkId: string;
  content: string;
  index: number;
  total: number;
  isLast: boolean;
  replace?: boolean | null;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
  reasoning?: string | null;
  firstToken?: boolean | null;
}

export interface ChatFinishedEvent {
  friendId: string;
  status: "done" | "stopped" | "failed";
  errorKind?: string | null;
  errorDetail?: string | null;
  rows: ChatMessageRow[];
}

export interface CompressResult {
  merged: number;
  pruned: number;
  promoted: number;
  summariesBefore: number;
  summariesAfter: number;
}

export const chatApi = {
  init: (friendId: string) => invoke<ChatInitView>("chat_init", { friendId }),
  messages: (friendId: string, limit?: number, beforeMs?: number) =>
    invoke<ChatMessageRow[]>("chat_messages", { friendId, limit: limit ?? null, beforeMs: beforeMs ?? null }),
  deleteMessage: (friendId: string, id: string) => invoke<boolean>("chat_delete_message", { friendId, id }),
  send: (friendId: string, content: string, quoteContent?: string) =>
    invoke<void>("chat_send", { input: { friendId, content, quoteContent: quoteContent ?? null } }),
  stop: (friendId: string) => invoke<void>("chat_stop", { friendId }),
  retry: (friendId: string, replyGroupId: string) => invoke<void>("chat_retry", { friendId, replyGroupId }),
  compress: (friendId: string) => invoke<CompressResult>("chat_compress", { friendId }),
};

/** 监听聊天事件（chat://stream / chat://finished），返回取消监听函数。非 Tauri 环境（测试）下空转。 */
export async function onChatEvent<T>(
  event: "chat://stream" | "chat://finished",
  handler: (payload: T) => void,
): Promise<() => void> {
  const g = globalThis as unknown as { __TAURI_INTERNALS__?: unknown };
  if (!g.__TAURI_INTERNALS__) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  const un = await listen<T>(event, (e) => handler(e.payload));
  return () => {
    void un();
  };
}

/** Token 预算 / 摘要设置键（settings 表，前后端共用口径）。 */
export const SETTING_KEYS = {
  maxOutputTokens: "token.budget.max_output_tokens",
  dailyWarnTokens: "token.budget.daily_warn_tokens",
  compressPct: "token.budget.compress_pct",
  summaryMode: "chat.summary_mode",
  showTokenUsage: "chat.show_token_usage",
  showThinking: "chat.show_thinking",
} as const;

export const DEFAULT_BUDGET = {
  maxOutputTokens: "1024",
  dailyWarnTokens: "200000",
  compressPct: "90",
  summaryMode: "local",
};
