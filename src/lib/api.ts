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
};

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
