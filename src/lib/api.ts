// Tauri 命令封装层：前端只经这里与 Rust 通信（不直连模型 API / 数据库 / Key 明文）。
import { invoke } from "@tauri-apps/api/core";
import type { ExportScanReport } from "./export-scan";

export type { ExportScanFinding, ExportScanReport } from "./export-scan";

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
  /** M9⑪：携带轮数（历史进上下文的轮数上限；null = 跟随全局 chat.recent_rounds，默认 15） */
  carryTurns?: number | null;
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
  /** M5 修复轮 P1-16：单朋友提示词包生效顺序（可改可排序） */
  promptPacks?: string[];
}

export interface ScheduleInput {
  start: string;
  end: string;
  /** M9②：作息总开关（false = 无作息恒在线） */
  enabled?: boolean;
  /** M9②：休息时回复 "normal" | "sleepy" | "offline" */
  restReply?: string;
  /** M9②：拍一拍后缀（空 = 只显示名字） */
  patSuffix?: string;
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
  remark: string | null;
  signature: string | null;
  tags: string | null;
  groupName: string | null;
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
  /** 头像 data URL（JSON 卡 avatar 字段 / PNG 卡整图）；预览确认后压缩导入 */
  avatar: string | null;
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
  return { start: "08:00", end: "22:00", enabled: true, restReply: "normal", patSuffix: "" };
}

function safeParse<T>(raw: string, fallback: T): T {
  try {
    const v: unknown = JSON.parse(raw);
    // 形状守卫：存量/导入数据可能是 "null"、数字、对象冒充数组等，
    // 直接当 T 用会在水合处崩（persona.fields / tags.map）。形状不符回落。
    if (Array.isArray(fallback)) return (Array.isArray(v) ? v : fallback) as T;
    if (fallback != null && typeof fallback === "object") {
      return (v != null && typeof v === "object" && !Array.isArray(v) ? v : fallback) as T;
    }
    return v as T;
  } catch {
    return fallback;
  }
}

function hydrateBinding(raw: string | null): ModelBinding | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  // "null"/"[]"/"123" 等 JSON 字面量不是裸 provider id（与 Rust parse_model_binding 同口径）
  if (trimmed === "null" || trimmed.startsWith("[")) return null;
  const v = safeParse<Record<string, unknown>>(raw, {});
  if (!v || typeof v !== "object" || !("providerId" in v) && !("provider_id" in v)) {
    // M0 遗留裸 provider id 容错
    if (trimmed && !trimmed.startsWith("{")) return { providerId: trimmed, model: null, contextWindow: null };
    return null;
  }
  const pidRaw = v.providerId ?? v.provider_id;
  const providerId = typeof pidRaw === "string" ? pidRaw.trim() : "";
  if (!providerId) return null;
  const windowRaw = v.contextWindow ?? v.context_window;
  const windowNum = windowRaw == null ? null : Number(windowRaw);
  return {
    providerId,
    model: v.model == null ? null : String(v.model),
    // 非法窗口值（NaN/≤0）归一为未知，不让 NaN 污染占用条与预算比较
    contextWindow: windowNum != null && Number.isFinite(windowNum) && windowNum > 0 ? windowNum : null,
  };
}

function hydrateFriend(rawIn: FriendFullRaw): FriendFull {
  const raw = (rawIn ?? {}) as FriendFullRaw;
  // 字段类型守卫：存量/导入坏行可能把字符串字段存成数字/对象、数字字段存成
  // 字符串等，逐字段归一到声明类型，不让坏值进 UI 崩渲染（persona.fields 等）。
  const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
  const asStrOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const asNumOrNull = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const asNum = (v: unknown): number => asNumOrNull(v) ?? 0;
  const persona = safeParse<Partial<PersonaInput>>(asStr(raw.persona), {});
  const fieldsRaw = (persona.fields ?? {}) as Partial<PersonaFields>;
  const samplingRaw = persona.sampling;
  const sampling: SamplingInput | null =
    samplingRaw != null && typeof samplingRaw === "object" && !Array.isArray(samplingRaw)
      ? {
          temperature: asNumOrNull(samplingRaw.temperature),
          topP: asNumOrNull(samplingRaw.topP),
          presencePenalty: asNumOrNull(samplingRaw.presencePenalty),
          frequencyPenalty: asNumOrNull(samplingRaw.frequencyPenalty),
          maxReplyTokens: asNumOrNull(samplingRaw.maxReplyTokens),
          carryTurns: asNumOrNull(samplingRaw.carryTurns),
        }
      : null;
  const scheduleRaw = safeParse<Partial<ScheduleInput>>(asStr(raw.schedule), {});
  const empty = emptyPersona();
  return {
    id: asStr(raw.id),
    name: asStr(raw.name),
    remark: asStrOrNull(raw.remark),
    avatarPath: asStrOrNull(raw.avatarPath),
    coverPath: asStrOrNull(raw.coverPath),
    signature: asStrOrNull(raw.signature),
    gender: asStrOrNull(raw.gender),
    age: asNumOrNull(raw.age),
    birthday: asStrOrNull(raw.birthday),
    region: asStrOrNull(raw.region),
    tags: safeParse<unknown[]>(asStr(raw.tags), []).filter(
      (t): t is string => typeof t === "string",
    ),
    groupName: asStrOrNull(raw.groupName),
    persona: {
      mode: typeof persona.mode === "string" ? persona.mode : empty.mode,
      fields: {
        personality: asStr(fieldsRaw.personality),
        background: asStr(fieldsRaw.background),
        speaking: asStr(fieldsRaw.speaking),
        relation: asStr(fieldsRaw.relation),
        bottomLine: asStr(fieldsRaw.bottomLine),
      },
      text: asStr(persona.text),
      greeting: asStr(persona.greeting),
      examples: asStr(persona.examples),
      systemPromptOverride: asStr(persona.systemPromptOverride),
      sampling,
      promptPacks: Array.isArray(persona.promptPacks)
        ? persona.promptPacks.filter((x): x is string => typeof x === "string")
        : undefined,
    },
    schedule: {
      start: typeof scheduleRaw.start === "string" && scheduleRaw.start ? scheduleRaw.start : emptySchedule().start,
      end: typeof scheduleRaw.end === "string" && scheduleRaw.end ? scheduleRaw.end : emptySchedule().end,
      enabled: typeof scheduleRaw.enabled === "boolean" ? scheduleRaw.enabled : true,
      restReply: typeof scheduleRaw.restReply === "string" ? scheduleRaw.restReply : "normal",
      patSuffix: asStr(scheduleRaw.patSuffix),
    },
    modelBinding: hydrateBinding(asStrOrNull(raw.modelBinding)),
    createdAt: asNum(raw.createdAt),
    updatedAt: asNum(raw.updatedAt),
  };
}

/**
 * 记忆三层注入预算（Token）：只计记忆三层（核心锚点/活跃上下文/临时状态），
 * 不含人设、世界书、提示词包、最近对话与摘要（摘要另有独立上限，见下）。
 * 用户可调：settings 键 `memory.token_budget`，默认 600、范围 200–2000，
 * 与 Rust engine::memory::TOKEN_BUDGET / parse_token_budget 同口径；
 * 前端唯一口径，页面读设置值经 parseMemoryTokenBudget 归一，勿再写死 600。
 */
export const MEMORY_TOKEN_BUDGET_DEFAULT = 600;
export const MEMORY_TOKEN_BUDGET_MIN = 200;
export const MEMORY_TOKEN_BUDGET_MAX = 2000;
/**
 * 摘要注入独立上限（不占三层预算）；本轮注入合计上限 = 三层预算 + 摘要上限。
 * 用户可调：settings 键 `memory.summary_token_budget`，默认 200、范围 0–1000
 * （0=不注入摘要），与 Rust parse_summary_token_budget 同口径；
 * 占用详情分母须读设置值经 parseSummaryTokenBudget 归一，勿写死 200。
 */
export const MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT = 200;
export const MEMORY_SUMMARY_TOKEN_BUDGET_MIN = 0;
export const MEMORY_SUMMARY_TOKEN_BUDGET_MAX = 1000;
/** 兼容旧引用：仅摘要上限默认值，展示口径须读设置值。 */
export const MEMORY_SUMMARY_TOKEN_BUDGET = MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT;
/**
 * 最近对话轮数（一问一答=1 轮）：每轮原样带给模型的历史长度。
 * 用户可调：settings 键 `chat.recent_rounds`，默认 15、范围 5–100；
 * 朋友级 persona.sampling.carryTurns 显式设置时优先于此全局值。
 * 与 Rust parse_recent_rounds 同口径。
 */
export const RECENT_ROUNDS_DEFAULT = 15;
export const RECENT_ROUNDS_MIN = 5;
export const RECENT_ROUNDS_MAX = 100;
/** 兼容旧引用：仅默认值，展示口径须读设置值。 */
export const MEMORY_INJECT_CAP = MEMORY_TOKEN_BUDGET_DEFAULT;

/** 解析 settings `memory.token_budget` 原始值：缺失/非法回默认 600，越界钳制 200–2000。 */
export function parseMemoryTokenBudget(raw: string | null | undefined): number {
  const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return MEMORY_TOKEN_BUDGET_DEFAULT;
  return Math.min(MEMORY_TOKEN_BUDGET_MAX, Math.max(MEMORY_TOKEN_BUDGET_MIN, n));
}

/** 解析 settings `memory.summary_token_budget` 原始值：缺失/非法回默认 200，越界钳制 0–1000。 */
export function parseSummaryTokenBudget(raw: string | null | undefined): number {
  const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT;
  return Math.min(MEMORY_SUMMARY_TOKEN_BUDGET_MAX, Math.max(MEMORY_SUMMARY_TOKEN_BUDGET_MIN, n));
}

/** 解析 settings `chat.recent_rounds` 原始值：缺失/非法回默认 15，越界钳制 5–100。 */
export function parseRecentRounds(raw: string | null | undefined): number {
  const n = raw == null ? NaN : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return RECENT_ROUNDS_DEFAULT;
  return Math.min(RECENT_ROUNDS_MAX, Math.max(RECENT_ROUNDS_MIN, n));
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

/**
 * 网络类 invoke 超时兜底：后端探测已有 15s 硬封顶，这里再加 20s 前端竞速，
 * 保证后端任何异常（任务 panic/无回调）时按钮 loading 也必然复位并给出中文
 * 错误，而不是无限转圈。
 */
function withInvokeTimeout<T>(p: Promise<T>, label: string, ms = 20_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}超时：${ms / 1000} 秒无响应，请检查网络与 baseUrl 后重试`)),
      ms,
    );
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export const api = {
  /** M5 修复轮 P1-24：库状态（含坏库自愈说明 recovery） */
  dbStatus: (): Promise<DbStatus> => invoke<DbStatus>("db_status"),
  providerList: () => invoke<ProviderView[]>("provider_list"),
  providerSave: (input: ProviderInput) => invoke<ProviderView>("provider_save", { input }),
  providerUsage: (id: string) => invoke<FriendBrief[]>("provider_usage", { id }),
  providerDelete: (id: string) => invoke<void>("provider_delete", { id }),
  providerTest: (id: string) => withInvokeTimeout(invoke<TestResult>("provider_test", { id }), "测试连接"),
  providerModels: (id: string) => withInvokeTimeout(invoke<ModelInfo[]>("provider_models", { id }), "拉取模型列表"),
  providerProbe: (baseUrl: string, apiKey: string | null, allowPrivateHttp: boolean) =>
    withInvokeTimeout(invoke<TestResult>("provider_probe", { baseUrl, apiKey, allowPrivateHttp }), "测试连接"),
  /**
   * 「更新可用模型」：后端命令 provider_fetch_models（与后端路约定）。
   * 入参沿用现有 provider 命令结构：已保存服务商传 providerId（后端用密钥库
   * 里的 Key），新建/改了 Key 时传 baseUrl + apiKey 明文（仅本次调用、不落库）；
   * allowPrivateHttp 与 provider_probe 同口径。返回 ModelInfo[]（含服务商标注的
   * contextWindow，1.0.18 起不再降为 id 数组丢窗口）；兼容旧 string[] 形态，
   * 无标注归一为 contextWindow=null。按 id 去重，标注优先保留有窗口的一条。
   */
  providerFetchModels: async (args: {
    providerId: string | null;
    baseUrl: string;
    apiKey: string | null;
    allowPrivateHttp: boolean;
  }): Promise<ModelInfo[]> => {
    const raw = await withInvokeTimeout(invoke<Array<string | ModelInfo>>("provider_fetch_models", { id: args.providerId, baseUrl: args.baseUrl, apiKey: args.apiKey, allowPrivateHttp: args.allowPrivateHttp }), "更新可用模型");
    const byId = new Map<string, ModelInfo>();
    for (const m of raw ?? []) {
      const info: ModelInfo = typeof m === "string"
        ? { id: m, contextWindow: null }
        : { id: m?.id ?? "", contextWindow: m?.contextWindow != null && Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : null };
      if (!info.id) continue;
      const prev = byId.get(info.id);
      if (!prev || (prev.contextWindow == null && info.contextWindow != null)) byId.set(info.id, info);
    }
    return Array.from(byId.values());
  },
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
      lorebook: (raw.lorebook ?? []).map((e) => ({ ...e, id: e.id ?? null })),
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
      lorebook: (raw.lorebook ?? []).map((e) => ({ ...e, id: e.id ?? null })),
      modelBinding: hydrateBinding(raw.full.modelBinding),
    };
  },
  friendSaveLorebook: (friendId: string, entries: LorebookInput[]) =>
    invoke<LorebookInput[]>("friend_save_lorebook", { friendId, entries }),
  friendSaveFull: async (input: FriendInput, entries: LorebookInput[]): Promise<FriendView> => {
    const raw = await invoke<{ full: FriendFullRaw; lorebook: LorebookInput[]; modelBinding: unknown }>(
      "friend_save_full",
      { input, entries },
    );
    return {
      full: hydrateFriend(raw.full),
      lorebook: (raw.lorebook ?? []).map((e) => ({ ...e, id: e.id ?? null })),
      modelBinding: hydrateBinding(raw.full.modelBinding),
    };
  },
  friendNameExists: (name: string, excludeId?: string | null) =>
    invoke<string | null>("friend_name_exists", { name, excludeId: excludeId ?? null }),
  friendDelete: (id: string) => invoke<number>("friend_delete", { id }),
  friendSetGroup: (friendId: string, groupName: string | null) =>
    invoke<number>("friend_set_group", { friendId, groupName }),
  dataWipeAll: () => invoke<void>("data_wipe_all"),
  charaParse: (fileBase64: string) => invoke<CharaCard>("chara_parse", { fileBase64 }),
  /** 导出前扫描角色卡文本：有命中前端弹确认抽屉，无命中直出（不删改）。 */
  charaExportScan: (friendId: string) =>
    invoke<ExportScanReport>("chara_export_scan", { friendId }),
  charaExport: (friendId: string, scanConfirmed = false) =>
    invoke<string>("chara_export", { friendId, scanConfirmed }),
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
  contentType: string;
  status: string;
  replyGroupId: string | null;
  usageInput: number | null;
  usageOutput: number | null;
  usageTotal: number | null;
  usageSource: string | null;
  model: string | null;
  meta: string | null;
  createdAt: number;
  /** SQLite rowid（P1-34 复合分页游标） */
  rowId: number;
}

export interface ChatUsageView {
  session: UsageSummary;
  last7Days: UsageSummary;
  last30Days: UsageSummary;
  /** M5 修复轮 P1-15：今日消耗与日提醒阈值（旧设置只存不用，现接线） */
  todayTokens: number;
  dailyWarnTokens: number;
}

/** M5 修复轮 P1-24：库状态（recovery 非空=坏库已重建，需从备份恢复） */
export interface DbStatus {
  schemaVersion: number;
  tableCount: number;
  businessTableCount: number;
  ftsEnabled: boolean;
  journalMode: string;
  dbBytes: number;
  recovery: string | null;
}

export interface ChatInitView {
  friendId: string;
  name: string;
  /** M9①：备注（顶栏显示名备注优先） */
  remark: string | null;
  avatar: string | null;
  wakeStart: string;
  wakeEnd: string;
  /** M9②：作息总开关（false = 无作息恒在线） */
  scheduleEnabled: boolean;
  /** M9②：休息时回复 "normal" | "sleepy" | "offline" */
  restReply: string;
  /** M9②：拍一拍后缀（空 = 只显示名字） */
  patSuffix: string;
  bound: boolean;
  model: string | null;
  contextWindow: number | null;
  /** M5 修复轮 P1-16：提示词包自动注入占用（估算 token，上下文占用条明示） */
  promptPackTokens: number;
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
  /** 退避重试提示（空内容事件）：typing 区显示状态行，不进正文 */
  retry?: ChatRetryNotice | null;
}

/** 模型调用退避重试提示（429/5xx/网络，引擎 router 发出）。 */
export interface ChatRetryNotice {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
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
  // M5 修复轮 P1-34：复合游标 (createdAt, rowId)——同毫秒消息翻页不跳过。
  messages: (friendId: string, limit?: number, beforeMs?: number, beforeRowId?: number) =>
    invoke<ChatMessageRow[]>("chat_messages", { friendId, limit: limit ?? null, beforeMs: beforeMs ?? null, beforeRowId: beforeRowId ?? null }),
  deleteMessage: (friendId: string, id: string) => invoke<boolean>("chat_delete_message", { friendId, id }),
  send: (friendId: string, content: string, quoteContent?: string, quoteId?: string | null, quoteAuthor?: string | null) =>
    invoke<void>("chat_send", {
      input: {
        friendId,
        content,
        quoteContent: quoteContent ?? null,
        quoteId: quoteId ?? null,
        quoteAuthor: quoteAuthor ?? null,
      },
    }),
  stop: (friendId: string) => invoke<void>("chat_stop", { friendId }),
  retry: (friendId: string, replyGroupId: string) => invoke<void>("chat_retry", { friendId, replyGroupId }),
  compress: (friendId: string) => invoke<CompressResult>("chat_compress", { friendId }),
};

/** 监听聊天事件（chat://stream / chat://finished），返回取消监听函数。非 Tauri 环境（测试）下空转。 */
export async function onChatEvent<T>(
  event: "chat://stream" | "chat://finished",
  handler: (payload: T) => void,
): Promise<() => void> {
  return onTauriEvent(event, handler);
}

/** 1.0.21 流式备份导出进度（backup://export-progress，rows/files 为累计值）。 */
export interface BackupProgressView {
  phase: "table" | "file" | "manifest" | "done" | string;
  table: string | null;
  rowsDone: number;
  rowsTotal: number;
  filesDone: number;
  filesTotal: number;
  bytesWritten: number;
}

export async function onBackupProgress(
  handler: (payload: BackupProgressView) => void,
): Promise<() => void> {
  return onTauriEvent("backup://export-progress", handler);
}

/** 流式导入进度（backup://import-progress，rows/files 为累计值）。 */
export async function onBackupImportProgress(
  handler: (payload: BackupProgressView) => void,
): Promise<() => void> {
  return onTauriEvent("backup://import-progress", handler);
}

/**
 * 备份文件分片上传（>1GB 流式导入）：4MiB 切片逐块 b64 追加到后端
 * .part 文件，前端内存只驻留一片，不再整文件 readAsDataURL。
 * 返回 uploadId 供 previewUpload/importUpload；失败自动 abort 清理。
 */
export async function uploadBackupFile(
  file: File,
  onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<string> {
  const CHUNK = 4 * 1024 * 1024;
  const uploadId = await invoke<string>("backup_upload_begin");
  try {
    let offset = 0;
    while (offset < file.size) {
      const slice = file.slice(offset, Math.min(offset + CHUNK, file.size));
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("读取文件失败"));
        reader.readAsDataURL(slice);
      });
      const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      offset += slice.size;
      await invoke<number>("backup_upload_chunk", { uploadId, b64 });
      onProgress?.(offset, file.size);
    }
    if (file.size === 0) onProgress?.(0, 0);
    return uploadId;
  } catch (e) {
    await invoke<void>("backup_upload_abort", { uploadId }).catch(() => undefined);
    throw e;
  }
}

async function onTauriEvent<T>(
  event: string,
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

/** Token 预算 / 摘要 / P14 设置键（settings 表，前后端共用口径）。 */
export const SETTING_KEYS = {
  maxOutputTokens: "token.budget.max_output_tokens",
  dailyWarnTokens: "token.budget.daily_warn_tokens",
  compressPct: "token.budget.compress_pct",
  summaryMode: "chat.summary_mode",
  memoryTokenBudget: "memory.token_budget", // 记忆三层注入预算，默认 600、钳制 200-2000（只算三层）
  summaryTokenBudget: "memory.summary_token_budget", // 摘要注入独立上限，默认 200、钳制 0-1000（0=不注入摘要）
  recentRounds: "chat.recent_rounds", // 最近对话轮数全局默认，默认 15、钳制 5-100（朋友级 carryTurns 优先）
  showTokenUsage: "chat.show_token_usage",
  showThinking: "chat.show_thinking",
  // P14（M3）
  enterSend: "chat.enter_send",
  splitPace: "chat.split_pace", // fast | normal | slow
  humanizer: "chat.humanizer", // P1-34：人味改写显式开关，1=开，默认 0 不改写正文
  notifyEnabled: "notify.enabled",
  notifyQuietStart: "notify.quiet_start", // HH:mm
  notifyQuietEnd: "notify.quiet_end",
  notifySound: "notify.sound", // on | off
  ttsRate: "tts.rate", // 0.5-2.0
  lockEnabled: "lock.enabled",
  lockTiming: "lock.timing", // immediate | 1m | 5m（离开后锁定时机，定版三档）
  momentsCover: "moments.cover", // 动态页封面背景 data URL（本地裁剪后，settings 表持久化）
} as const;

export const DEFAULT_BUDGET = {
  maxOutputTokens: "1024",
  dailyWarnTokens: "200000",
  compressPct: "90",
  summaryMode: "local",
};

// ---------------------------------------------------------------------------
// M2 社交壳（P01/P02/P03/P04/P06/P09）：会话、本地搜索、动态、统计、我的资料
// ---------------------------------------------------------------------------

export interface ConversationOverview {
  friendId: string;
  name: string;
  remark: string | null;
  avatar: string | null;
  wakeStart: string;
  wakeEnd: string;
  pinned: boolean;
  muted: boolean;
  unread: number;
  draft: string | null;
  draftQuote: string | null;
  lastPreview: string | null;
  lastRole: string | null;
  lastStatus: string | null;
  lastMessageAt: number | null;
  modelBound: boolean;
}

export interface SearchHit {
  friendId: string;
  friendName: string;
  avatar: string | null;
  messageId: string | null;
  snippet: string;
  createdAt: number | null;
}

export interface SearchHits {
  friends: SearchHit[];
  messages: SearchHit[];
  /** M9⑨：全局搜索覆盖动态（备注命中在 friends 内） */
  moments: SearchHit[];
  /** 1.0.21：有界扫描预算耗尽/候选封顶，结果可能不完整（旧后端缺失=未截断） */
  truncated?: boolean;
}

export interface MomentRow {
  id: string;
  authorKind: "me" | "friend";
  authorFriendId: string | null;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  /** data URL 图片（压缩图，原图不进库不外发） */
  images: string[];
  /** 缩略图（M3 审计⑪）：列表接口只带 thumbs 不带大图；详情接口两者都带 */
  thumbs: string[];
  location: string | null;
  /** M9⑦：可见范围 "all" | "private"（仅自己可见） */
  visibility: string;
  createdAt: number;
}

export interface RelationStats {
  daysSinceMet: number;
  messageCount: number;
  memoryCount: number;
  totalTokens: number;
}

export interface GlobalStats {
  friendCount: number;
  messageCount: number;
  momentCount: number;
  totalTokens: number;
  monthInputTokens: number;
  monthOutputTokens: number;
  monthTotalTokens: number;
  monthTurns: number;
  unreturnedUsageTurns: number;
}

export interface MeProfile {
  name: string;
  avatar: string | null;
  signature: string;
}

export const socialApi = {
  conversationList: () => invoke<ConversationOverview[]>("conversation_list"),
  conversationSetFlags: (friendId: string, pinned: boolean | null, muted: boolean | null) =>
    invoke<void>("conversation_set_flags", { friendId, pinned, muted }),
  conversationMarkRead: (friendId: string) => invoke<void>("conversation_mark_read", { friendId }),
  conversationSetDraft: (friendId: string, draft: string | null, quote: string | null) =>
    invoke<void>("conversation_set_draft", { friendId, draft, quote }),
  conversationClear: (friendId: string) => invoke<number>("conversation_clear", { friendId }),
  /** 删除会话（P01）：删记录与会话状态，朋友保留。 */
  conversationDelete: (friendId: string) => invoke<number>("conversation_delete", { friendId }),
  searchAll: (query: string) => invoke<SearchHits>("search_all", { query }),
  messageFriend: (messageId: string) => invoke<string | null>("message_friend", { messageId }),
  momentList: (author: string | null, limit?: number, before?: number | null) =>
    invoke<MomentRow[]>("moment_list", { author, limit: limit ?? 20, before: before ?? null }),
  momentGet: (id: string) => invoke<MomentRow | null>("moment_get", { id }),
  momentSave: (content: string, images: string[], thumbs: string[], location: string | null, authorFriendId: string | null, visibility?: string) =>
    invoke<MomentRow>("moment_save", { content, images, thumbs, location, authorFriendId, visibility: visibility ?? null }),
  momentDelete: (id: string) => invoke<boolean>("moment_delete", { id }),
  momentCount: (author: string | null) => invoke<number>("moment_count", { author }),
  relationStats: (friendId: string) => invoke<RelationStats>("relation_stats", { friendId }),
  globalStats: () => invoke<GlobalStats>("global_stats"),
  meProfileGet: () => invoke<MeProfile | null>("me_profile_get"),
  meProfileSet: (profile: MeProfile) => invoke<void>("me_profile_set", { profile }),
};

// ---------------------------------------------------------------------------
// P11 插件中心（M3）：包安装校验、三源市场、资产读取、表情消息
// ---------------------------------------------------------------------------
/** M9⑫：插件声明式 UI 扩展位条目（纯数据；动作仅 open:<路由白名单> / prompt:<文本>）。 */
export interface PluginUiEntry {
  slot: string;
  label: string;
  icon?: string;
  action: string;
}

/** 主题包多样式变体（洒金气泡等）：包内图片 + 文字色，详情页切换。 */
export interface PluginVariantInfo {
  id: string;
  name: string;
  /** 包内图片相对路径（assets/*.webp 等），引擎读为 data URI 注入 --bubble-bg-image */
  asset: string;
  textColor?: string;
}

export interface PluginManifestInfo {
  id: string;
  name: string;
  version: string;
  kind: "theme" | "prompt" | "emoji";
  author: string;
  description: string;
  permissions: string[];
  scope: string;
  /** M9⑫：声明式 UI 扩展位条目 */
  ui?: PluginUiEntry[];
  /** M9⑫：完整性签名（空 = 未签名包，隔离运行） */
  signature?: string;
  /** 主题包多样式变体（无变体包缺省/空） */
  variants?: PluginVariantInfo[];
}

/** 插件治理信任分级（后端唯一口径）：official=官方签名钉扎命中；
 *  verified=完整性签名有效但非官方；unverified=未签名/签名无效/被篡改。 */
export type PluginTrust = "official" | "verified" | "unverified";

export interface InstalledPluginInfo extends PluginManifestInfo {
  enabled: boolean;
  /** M9⑫：签名有效（未签名/篡改 = false，UI 扩展位隔离不注入） */
  verified: boolean;
  /** 信任分级；旧数据缺失时前端按 verified 降级推导，永不推导为 official。 */
  trust?: PluginTrust;
  /** 受限模式（非 official）：禁高风险挂点、禁自动/批量更新。 */
  restricted?: boolean;
  autoUpdateAllowed?: boolean;
  /** 已声明但被受限模式拦截的挂点 id。 */
  blockedSlots?: string[];
  /** 完整清单（含声明式 UI 扩展位条目） */
  manifest: PluginManifestInfo;
}

/** 本地导入预览：manifest + 信任分级（确认安装前明示受限面）。 */
export interface PluginInspectInfo extends PluginManifestInfo {
  trust: PluginTrust;
  restricted: boolean;
  autoUpdateAllowed: boolean;
  blockedSlots: string[];
}

export const pluginApi = {
  /** auto=true 为自动/批量更新通道，后端按信任分级拒绝非 official。 */
  installB64: (b64: string, auto = false) =>
    invoke<PluginManifestInfo>("plugin_install", { b64, auto }),
  /** M4 审计③：本地导入先解析 manifest（含权限与信任分级），展示确认后才 install。 */
  inspectB64: (b64: string) => invoke<PluginInspectInfo>("plugin_inspect", { b64 }),
  uninstall: (id: string) => invoke<void>("plugin_uninstall", { id }),
  // 后端 InstalledPlugin 只有 id/name/version/kind/enabled + manifest 嵌套，
  // 无扁平 author/description/permissions/scope：旧前端直读 p.author 恒
  // undefined，已安装列表/详情作者永远「未知作者」、描述空白。此处统一
  // 把 manifest 字段摊平（行字段优先，防 manifest 与登记不一致时串名）。
  list: async (): Promise<InstalledPluginInfo[]> => {
    const rows = await invoke<InstalledPluginInfo[]>("plugin_list");
    return (Array.isArray(rows) ? rows : []).map((p) => ({
      ...(p.manifest ?? ({} as PluginManifestInfo)),
      ...p,
      author: p.author ?? p.manifest?.author ?? "",
      description: p.description ?? p.manifest?.description ?? "",
      permissions: p.permissions ?? p.manifest?.permissions ?? [],
      scope: p.scope ?? p.manifest?.scope ?? "",
      ui: p.ui ?? p.manifest?.ui ?? [],
      variants: p.variants ?? p.manifest?.variants ?? [],
    }));
  },
  setEnabled: (id: string, enabled: boolean) => invoke<void>("plugin_set_enabled", { id, enabled }),
  emojiImages: (id: string) => invoke<[string, string][]>("plugin_emoji_images", { id }),
  promptEntries: (id: string) => invoke<[string, string][]>("plugin_prompt_entries", { id }),
  /** variant=主题包变体 id（洒金气泡切换）；缺省取包内首个变体，无变体包忽略。 */
  themeVariables: (id: string, variant?: string) =>
    invoke<Record<string, string>>("plugin_theme_variables", { id, variant: variant ?? null }),
  registryFetch: (urls: string[]) =>
    // 桥层 RegistryResult 带 serde camelCase，实际字段 sourceUrl（1.0.22 修：旧读 source_url 恒 undefined）
    invoke<{ sourceUrl: string; items: unknown }>("plugin_registry_fetch", { urls }),
  download: (url: string, expectSha256: string) =>
    invoke<string>("plugin_download", { url, expectSha256 }),
  sendEmoji: (friendId: string, dataUrl: string) =>
    invoke<string>("message_send_emoji", { friendId, dataUrl }),
};

// ---------------------------------------------------------------------------
// M4 审计① P1：应用锁（BiometricPrompt 真锁）与系统通知真链路
// ---------------------------------------------------------------------------
/** 应用锁时机三档（定版）：离开即锁 / 离开 1 分钟后锁 / 离开 5 分钟后锁；冷启动恒锁。 */
export type LockTiming = "immediate" | "1m" | "5m";
export interface LockConfig {
  enabled: boolean;
  timing: LockTiming;
  canAuth?: boolean;
}

export interface NotifyPostResult {
  sent: boolean;
  reason?: string;
}

export const appApi = {
  lockSetConfig: (enabled: boolean, timing: LockTiming) =>
    invoke<{ ok: boolean }>("app_lock_set_config", { enabled, timing }),
  lockAuth: (reason?: string) => invoke<{ ok: boolean }>("app_lock_auth", { reason: reason ?? null }),
  /** sound/vibrate 传给 Kotlin 选通知渠道：sound = notifySound && soundChoice!=="silent"。 */
  notifyPost: (title: string, body: string, opts?: { sound?: boolean; vibrate?: boolean }) =>
    invoke<NotifyPostResult>("app_notify_post", {
      title,
      body,
      sound: opts?.sound ?? true,
      vibrate: opts?.vibrate ?? true,
    }),
  notifyRequest: () =>
    invoke<{ granted: boolean; requested?: boolean }>("app_notify_request"),
  notifyGranted: () => invoke<{ granted: boolean }>("app_notify_granted"),
};

/** M4 审计②：版本信息由 Rust 构建注入（禁页面手写常量漂移）。 */
export interface AppInfoView {
  version: string;
  versionCode: number;
  dataFormatVersion: string;
  schemaVersion: number;
  platform: string;
  keystoreBackend: string;
}

export const appInfo = () => invoke<AppInfoView>("app_info");
/** 最近 N 行本地日志（诊断导出用；Rust 侧已脱敏，不含 Key/聊天内容）。 */
export const logTail = (maxLines = 40) => invoke<string>("log_tail", { maxLines });

/** M4 审计④ P10：系统栏外观 / 聊天背景文件存储。 */
export const systemSetAppearance = (dark: boolean) =>
  invoke<void>("system_set_appearance", { dark });
export const themeBgSave = (friendId: string | null, b64: string) =>
  invoke<string>("theme_bg_save", { friendId, b64 });
export const themeBgRemove = (friendId: string | null) =>
  invoke<void>("theme_bg_remove", { friendId });
/** M5 修复轮 P1-29：背景文件读回 data URL（asset 协议保持禁用） */
export const themeBgLoad = (friendId: string | null) =>
  invoke<string | null>("theme_bg_load", { friendId });

// ---------------------------------------------------------------------------
// M9 后端补齐轮：记忆三层 / 上下文分层用量 / 提示词包 / 分组 / 动态互动 /
// 月度 Token 预算 / 本地占用 / 附件消息 / 备份加密 / 单朋友 .xuyu 包
// ---------------------------------------------------------------------------
export interface MemoryLayerStatsView {
  anchorCount: number;
  activeCount: number;
  ephemeralCount: number;
  summaryCount: number;
  /** 本轮注入量（估算 token；上限 = 三层预算 memory.token_budget + 摘要上限 memory.summary_token_budget） */
  lastInjectTokens: number;
}

/** 记忆条目来源摘要：srcIds 指向本地 raw 缓冲原文，滚出缓冲后 sources 为空。 */
export interface MemorySourceView {
  id: number;
  /** user / assistant */
  role: string;
  snippet: string;
  ts: number;
}

export interface MemoryEntryView {
  id: string;
  layer: number;
  content: string;
  category: string;
  importance: number;
  createdAt: number;
  /** 来源 raw 消息编号（手动锚点为空；旧后端缺失时前端按空处理） */
  srcIds?: number[];
  /** 来源摘要（仍可解析到原文的部分） */
  sources?: MemorySourceView[];
  /** 1.0.31 B 融入：本地规则标题卡（旧后端/旧数据缺失时为空） */
  title?: string;
  /** 1.0.31 B 融入：已被同槽位新值替代，保留可查、不注入 */
  superseded?: boolean;
}

/** M9⑤：上下文分层用量（全部为本地粗估，只作占比参考、不计量）。
 * fromLastRound=true 时三项来自引擎上一轮真实组装估算（系统规则/时间/世界书/
 * 情绪/引用等全部段已映射进三层）；false 时为静态估算兜底（不含上述注入段，
 * 系统性偏小）。两种口径 UI 都必须标注「估算」，真实占用只认 usage。
 * thinkingTokens 为历史思考、发送不进 prompt，单列仅供参考不计 total；
 * promptPackTokens 为提示词包自动注入块，是 personaTokens 的子集（已含在内，
 * 展示净人设时应扣本字段而非 chat_init 的同名字段，两次取数时点不同会串数）。 */
export interface ContextUsageView {
  personaTokens: number;
  memoryTokens: number;
  historyTokens: number;
  promptPackTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  contextWindow: number | null;
  fromLastRound?: boolean;
}

export interface RegenerateSummaryResult {
  /** 本次新生成的摘要条数（0 = 无可摘要对话，旧摘要保留） */
  summaryCount: number;
  messageCount: number;
}

export interface ClearMemoryLayersResult {
  memoryCount: number;
  summaryCount: number;
  rawCount: number;
}

export interface PromptPackView {
  id: string;
  name: string;
  content: string;
  scope: "global" | "friend";
  friendId: string | null;
  enabled: boolean;
  orderIndex: number;
  createdAt: number;
  updatedAt: number;
}

export interface FriendGroupView {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: number;
}

export interface MomentCommentView {
  id: string;
  momentId: string;
  authorKind: string;
  authorFriendId: string | null;
  authorName: string;
  content: string;
  createdAt: number;
  /** 1.0.14 回复对象：null/缺失 = 普通评论（旧后端兼容） */
  replyToKind?: string | null;
  replyToFriendId?: string | null;
  replyToName?: string | null;
}

/** 发表回复时传的回复对象（点哪条评论回复哪条） */
export interface MomentReplyTo {
  kind: string;
  friendId: string | null;
  name: string;
}

export interface MomentLikerView {
  kind: string;
  friendId: string | null;
  name: string;
  avatar: string | null;
}

export interface MomentSocialView {
  commentCount: number;
  likeCount: number;
  likedByMe: boolean;
  visibility: string;
  /** 1.0.14 点赞人名单（真名，备注优先）；旧后端缺失时前端回退计数文案 */
  likers?: MomentLikerView[];
}

export interface TokenBudgetStatusView {
  monthlyBudget: number;
  monthUsed: number;
  /** -1 = 不限 */
  monthRemaining: number;
  warn80: boolean;
}

export interface LocalUsageView {
  dbBytes: number;
  totalBytes: number;
}

export interface FriendPackSectionsInput {
  persona: boolean;
  chat: boolean;
  memories: boolean;
  moments: boolean;
}

export interface FriendPackEstimateView {
  sizeBytes: number;
  counts: Record<string, number>;
}

export interface FriendPackExportResult {
  /** 包 >64MB 时为空（流式落盘不回读内存）：见 b64 为空只提示 savedPath，勿分享空文件 */
  b64: string;
  fileName: string;
  savedPath: string;
  sizeBytes: number;
  encrypted: boolean;
}

export interface FriendPackPreviewView {
  format: string;
  friendName: string;
  counts: Record<string, number>;
  imageFiles: number;
  createdAt: number;
  appVersion: string;
  encrypted: boolean;
}

export const m9Api = {
  // ④ 记忆三层：条数 / 条目 / 锚点增删清 / 本轮注入量
  memoryStats: (friendId: string) => invoke<MemoryLayerStatsView>("memory_stats", { friendId }),
  memoryEntries: (friendId: string, layer?: number | null) =>
    invoke<MemoryEntryView[]>("memory_entries", { friendId, layer: layer ?? null }),
  memoryAnchorAdd: (friendId: string, content: string) =>
    invoke<string>("memory_anchor_add", { friendId, content }),
  memoryAnchorDelete: (friendId: string, id: string) =>
    invoke<boolean>("memory_anchor_delete", { friendId, id }),
  memoryAnchorClear: (friendId: string) => invoke<number>("memory_anchor_clear", { friendId }),
  /** 记忆条目改（任意层 0/1/2，内容 1-2000 字） */
  memoryEntryUpdate: (friendId: string, id: string, content: string) =>
    invoke<boolean>("memory_entry_update", { friendId, id, content }),
  /** 记忆条目删（任意层 0/1/2，软删后不再注入） */
  memoryEntryDelete: (friendId: string, id: string) =>
    invoke<boolean>("memory_entry_delete", { friendId, id }),
  /** 重新生成摘要（本地抽取，零 Token） */
  memoryRegenerateSummary: (friendId: string) =>
    invoke<RegenerateSummaryResult>("memory_regenerate_summary", { friendId }),
  /** 清空记忆三层 + 摘要 + raw（保留人设） */
  memoryClearLayers: (friendId: string) =>
    invoke<ClearMemoryLayersResult>("memory_clear_layers", { friendId }),
  // ⑤ 上下文分层用量
  contextUsage: (friendId: string) => invoke<ContextUsageView>("context_usage", { friendId }),
  // ⑥ 提示词包 CRUD/排序/启停（enabled=自动注入按 scope；芯片临时注入走 chatApi.send）
  promptPackList: () => invoke<PromptPackView[]>("prompt_pack_list"),
  promptPackSave: (input: { id?: string | null; name: string; content: string; scope: string; friendId?: string | null; enabled: boolean }) =>
    invoke<string>("prompt_pack_save", { id: input.id ?? null, name: input.name, content: input.content, scope: input.scope, friendId: input.friendId ?? null, enabled: input.enabled }),
  promptPackDelete: (id: string) => invoke<boolean>("prompt_pack_delete", { id }),
  promptPackReorder: (ids: string[]) => invoke<void>("prompt_pack_reorder", { ids }),
  promptPackSetEnabled: (id: string, enabled: boolean) =>
    invoke<boolean>("prompt_pack_set_enabled", { id, enabled }),
  // ⑧ 分组实体表（空组持久化 / 删组改名 / 进备份）
  groupList: () => invoke<FriendGroupView[]>("group_list"),
  groupEnsure: (name: string) => invoke<FriendGroupView>("group_ensure", { name }),
  groupRename: (id: string, name: string) => invoke<void>("group_rename", { id, name }),
  groupDelete: (id: string) => invoke<boolean>("group_delete", { id }),
  // ⑦ 动态 visibility + 评论（200 字上限）/ 点赞（仅自己）
  momentSetVisibility: (id: string, visibility: string) =>
    invoke<boolean>("moment_set_visibility", { id, visibility }),
  momentCommentList: (momentId: string) =>
    invoke<MomentCommentView[]>("moment_comment_list", { momentId }),
  momentCommentAdd: (momentId: string, content: string, replyTo?: MomentReplyTo | null) =>
    invoke<MomentCommentView>("moment_comment_add", { momentId, content, replyTo: replyTo ?? null }),
  momentCommentDelete: (id: string) => invoke<boolean>("moment_comment_delete", { id }),
  momentLikeToggle: (momentId: string) => invoke<boolean>("moment_like_toggle", { momentId }),
  momentSocial: (momentId: string) => invoke<MomentSocialView>("moment_social", { momentId }),
  // ⑨ 月度 Token 预算（80% 提醒）/ 本地占用
  tokenBudget: () => invoke<TokenBudgetStatusView>("token_budget"),
  tokenBudgetSet: (monthlyBudget: number) => invoke<void>("token_budget_set", { monthlyBudget }),
  localUsage: () => invoke<LocalUsageView>("local_usage"),
  // ⑪ 附件消息（image/camera → 消息流图片；voice → content_type=voice，name 传时长秒数；
  // file/location → meta.attach 标记 + 文本占位）
  sendAttachment: (friendId: string, kind: "image" | "camera" | "file" | "location" | "voice", data: string, name?: string) =>
    invoke<{ id: string }>("message_send_attachment", { friendId, kind, data, name: name ?? null }),
  // ⑩ 单朋友 .xuyu 包：预计大小 / 导出（可密码加密）/ 预览 / 导入恢复
  friendPackEstimate: (friendId: string, sections: FriendPackSectionsInput) =>
    invoke<FriendPackEstimateView>("friend_pack_estimate", { friendId, sections }),
  /** 导出前扫描单朋友包文本：有命中前端弹确认抽屉，无命中直出（不删改）。 */
  friendPackScan: (friendId: string, sections: FriendPackSectionsInput, includeFiles = true) =>
    invoke<ExportScanReport>("friend_pack_scan", { friendId, sections, includeFiles }),
  friendPackExport: (friendId: string, sections: FriendPackSectionsInput, password?: string | null, format?: "xuyu" | "json", scanConfirmed = false) =>
    invoke<FriendPackExportResult>("friend_pack_export", { friendId, sections, password: password ?? null, format: format ?? null, scanConfirmed }),
  friendPackPreview: (b64: string, password?: string | null) =>
    invoke<FriendPackPreviewView>("friend_pack_preview", { b64, password: password ?? null }),
  friendPackImport: (b64: string, password: string | null, mode: "merge" | "overwrite") =>
    invoke<BackupImportReport>("friend_pack_import", { b64, password, mode }),
  /** 1.0.22 分片上传版单朋友包预览/导入（流式，>512MB 不全量进内存）：
   *  先 uploadBackupFile 分片上传拿 uploadId，再走文件版命令；导入成功后端删 .part，
   *  失败保留可重试，放弃时 backupApi.abortUpload 清理。 */
  friendPackPreviewUpload: (uploadId: string, password?: string | null) =>
    invoke<FriendPackPreviewView>("friend_pack_preview_upload", { uploadId, password: password ?? null }),
  friendPackImportUpload: (uploadId: string, password: string | null, mode: "merge" | "overwrite") =>
    invoke<BackupImportReport>("friend_pack_import_upload", { uploadId, password, mode }),
};
// ---------------------------------------------------------------------------
// P13 数据备份（M4）：全量导出/预览/导入/自动备份/快照回滚；Key 永不进备份（O4B）
// ---------------------------------------------------------------------------
export interface BackupSectionsInput {
  friends: boolean;
  messages: boolean;
  momentsImages: boolean;
  plugins: boolean;
}

export interface BackupExportResult {
  /** 包 >64MB 时为空（流式落盘不回读内存）：见 b64 为空只提示 savedPath，勿分享空文件 */
  b64: string;
  fileName: string;
  savedPath: string;
  sizeBytes: number;
}

export interface BackupStats {
  friendCount: number;
  messageCount: number;
  momentCount: number;
  totalBytes: number;
  lastBackupAt: number;
}

export interface BackupPreviewView {
  format: string;
  formatVersion: number;
  appVersion: string;
  schemaVersion: number;
  createdAt: number;
  sections: string[];
  counts: Record<string, number>;
  imageFiles: number;
  pluginFiles: number;
  providersNeedKey: number;
  needsMigration: boolean;
}

export interface BackupImportReport {
  imported: Record<string, number>;
  mode: string;
  snapshotPath: string | null;
  migratedFrom: number | null;
  /** M5-0.5：图片/插件文件落盘失败明细（DB 已提交，失败仅资产） */
  fileErrors: string[];
}

export interface SnapshotItem {
  name: string;
  atMs: number;
  sizeBytes: number;
}

export const backupApi = {
  stats: () => invoke<BackupStats>("backup_stats"),
  /** 导出前扫描全量备份文本：有命中前端弹确认抽屉，无命中直出（不删改）。 */
  backupScan: (s: BackupSectionsInput) =>
    invoke<ExportScanReport>("backup_scan", {
      friends: s.friends,
      messages: s.messages,
      momentsImages: s.momentsImages,
      plugins: s.plugins,
    }),
  exportZip: (s: BackupSectionsInput, password?: string | null, scanConfirmed = false) =>
    invoke<BackupExportResult>("backup_export", {
      friends: s.friends,
      messages: s.messages,
      momentsImages: s.momentsImages,
      plugins: s.plugins,
      scanConfirmed,
      password: password ?? null,
    }),
  preview: (b64: string, password?: string | null) =>
    invoke<BackupPreviewView>("backup_preview", { b64, password: password ?? null }),
  importZip: (b64: string, mode: "merge" | "overwrite", password?: string | null) =>
    invoke<BackupImportReport>("backup_import", { b64, mode, password: password ?? null }),
  autoRun: (maxCopies: number, intervalDays: number) =>
    invoke<string | null>("backup_auto_run", { maxCopies, intervalDays }),
  snapshotList: () => invoke<SnapshotItem[]>("backup_snapshot_list"),
  rollback: (snapshotName: string) =>
    invoke<BackupImportReport>("backup_rollback", { snapshotName }),
  /** 分片上传版预览/导入（流式，>1GB 不全量进内存） */
  previewUpload: (uploadId: string, password?: string | null) =>
    invoke<BackupPreviewView>("backup_preview_upload", {
      uploadId,
      password: password ?? null,
    }),
  importUpload: (uploadId: string, mode: "merge" | "overwrite", password?: string | null) =>
    invoke<BackupImportReport>("backup_import_upload", {
      uploadId,
      mode,
      password: password ?? null,
    }),
  abortUpload: (uploadId: string) =>
    invoke<void>("backup_upload_abort", { uploadId }),
};

// ---------------------------------------------------------------------------
// M4-C 更新全链路：清单检查 → 下载（SHA-256 校验）→ 签名校验 → FileProvider 真安装
// ---------------------------------------------------------------------------
export interface UpdateManifestView {
  version: string;
  versionCode: number;
  apkUrl: string;
  sha256: string;
  minSystem: string;
  releaseNotes: string;
}

export const updateApi = {
  check: (currentVersionCode: number) =>
    invoke<{ manifest: UpdateManifestView; isNewer: boolean; currentVersionCode: number }>(
      "update_check",
      { currentVersionCode },
    ),
  download: (apkUrl: string, sha256: string) =>
    invoke<{ path: string; sizeBytes: number; sha256Ok: boolean }>("update_download", {
      apkUrl,
      sha256,
    }),
  verifySignature: (apkPath: string) =>
    invoke<{ ok: boolean; current: string; target: string }>("update_verify_signature", {
      apkPath,
    }),
  install: (apkPath: string) => invoke<{ ok: boolean; launched: boolean }>("update_install", {
    apkPath,
  }),
};

// ---------------------------------------------------------------------------
// T3A 桌面互通转换层（M4）：桌面数据包 ↔ 移动数据；apiKey 互通导入时丢弃（Key 重填）
// ---------------------------------------------------------------------------
export const desktopApi = {
  preview: (b64: string) => invoke<BackupPreviewView>("desktop_preview", { b64 }),
  importZip: (b64: string, mode: "merge" | "overwrite") =>
    invoke<BackupImportReport>("desktop_import", { b64, mode }),
  exportZip: () => invoke<BackupExportResult>("desktop_export"),
};

// ---------------------------------------------------------------------------
// M4 审计① P1：提示音文件（App 内播放；系统通知走渠道默认音）
// ---------------------------------------------------------------------------
export function playNotifySound(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const audio = new Audio("notify.mp3");
      audio.play().then(() => resolve(true)).catch(() => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/** 免打扰判定：start-end 跨午夜支持；时段外返回 false。
 * 坏值（非数字/空）按无免打扰处理；超界时分钳到 23:59 内，不让判定漂移。 */
export function inQuietHours(now: Date, start: string, end: string): boolean {
  const toMin = (t: string): number | null => {
    const [h, m] = (t ?? "").split(":").map((x) => Number(x));
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return Math.min(23, Math.max(0, h)) * 60 + Math.min(59, Math.max(0, m));
  };
  if (!Number.isFinite(now.getTime())) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  const s = toMin(start);
  const e = toMin(end);
  if (s == null || e == null || s === e) return false;
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}
