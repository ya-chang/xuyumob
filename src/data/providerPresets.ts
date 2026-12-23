// P12 服务商预设模板：移植自桌面端 moli-min 的服务商预设清单（S3 附录「模型路由 + 20 家服务商预设」）。
// baseUrl / 默认模型与桌面一致；模型列表是「离线参考清单」，真实可选列表以「测试连接」拉取 /models 为准。

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  /** 私网 http（Ollama 类）需要用户显式勾选才放行 */
  privateHttp?: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", models: ["deepseek-v4-flash", "deepseek-v4-pro", "deepseek-chat", "deepseek-reasoner"] },
  { id: "siliconflow", name: "硅基流动 SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1", defaultModel: "deepseek-ai/DeepSeek-V4-Flash", models: ["deepseek-ai/DeepSeek-V4-Flash", "deepseek-ai/DeepSeek-V3.2", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen3-8B", "Qwen/Qwen3-32B"] },
  { id: "mimo", name: "MiMo（小米）", baseUrl: "https://api.xiaomimimo.com/v1", defaultModel: "mimo-v2.5", models: ["mimo-v2.5-pro", "mimo-v2.5"] },
  { id: "zhipu", name: "智谱AI（GLM）", baseUrl: "https://open.bigmodel.cn/api/paas/v4", defaultModel: "glm-4.7", models: ["glm-5.2", "glm-5", "glm-4.7", "glm-4.7-flash"] },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o", models: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1-mini"] },
  { id: "qwen", name: "通义千问（阿里云百炼）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-plus", models: ["qwen-plus", "qwen-max", "qwen-turbo", "qwen3-30b-a3b"] },
  { id: "kimi", name: "Kimi（月之暗面）", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "moonshot-v1-8k", models: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "kimi-k2-turbo-preview"] },
  { id: "minimax", name: "MiniMax", baseUrl: "https://api.minimax.cn/v1", defaultModel: "MiniMax-Text-01", models: ["MiniMax-Text-01", "MiniMax-M1", "abab6.5s-chat"] },
  { id: "doubao", name: "豆包（火山方舟）", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", defaultModel: "doubao-seed-1-6-250615", models: ["doubao-seed-1-6-250615", "doubao-seed-1-6-flash-250615", "doubao-pro-32k"] },
  { id: "baidu", name: "百度千帆（文心）", baseUrl: "https://qianfan.baidubce.com/v2", defaultModel: "ernie-4.5-turbo-128k", models: ["ernie-4.5-turbo-128k", "ernie-4.5-turbo-64k", "ernie-x1-turbo-32k"] },
  { id: "hunyuan", name: "腾讯混元", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", defaultModel: "hunyuan-turbo", models: ["hunyuan-turbo", "hunyuan-standard", "hunyuan-thinking"] },
  { id: "stepfun", name: "阶跃星辰 StepFun", baseUrl: "https://api.stepfun.com/v1", defaultModel: "step-3-mini", models: ["step-3-mini", "step-2-mini", "step-1-32k"] },
  { id: "llama", name: "零一万物 Yi", baseUrl: "https://api.lingyiwanwu.com/v1", defaultModel: "yi-lightning", models: ["yi-lightning", "yi-large", "yi-large-turbo"] },
  { id: "openrouter", name: "OpenRouter（聚合网关）", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "deepseek/deepseek-chat", models: ["deepseek/deepseek-chat", "deepseek/deepseek-r1", "openai/gpt-4o", "anthropic/claude-3.5-sonnet"] },
  { id: "gemini", name: "Google Gemini（兼容接口）", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-2.0-flash", models: ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"] },
  { id: "xai", name: "xAI Grok", baseUrl: "https://api.x.ai/v1", defaultModel: "grok-3-mini", models: ["grok-3", "grok-3-mini", "grok-2-1212"] },
  { id: "groq", name: "Groq（高速推理）", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "llama-3.3-70b-versatile", models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "gemma2-9b-it"] },
  { id: "mistral", name: "Mistral AI", baseUrl: "https://api.mistral.ai/v1", defaultModel: "mistral-large-latest", models: ["mistral-large-latest", "mistral-small-latest", "codestral-latest"] },
  { id: "ollama", name: "Ollama（本地部署）", baseUrl: "http://localhost:11434/v1", defaultModel: "qwen2.5", models: ["qwen2.5", "llama3", "mistral", "deepseek-r1"], privateHttp: true },
  { id: "custom", name: "自定义服务（OpenAI 兼容，自填地址）", baseUrl: "", defaultModel: "", models: [] },
];

export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

