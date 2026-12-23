/**
 * 1.0.18 模块B：模型上下文窗口的来源解析与内置标注表。
 *
 * 背景：OpenAI 官方 /models 不返回 context length，聚合网关才有扩展字段；
 * 只靠「服务商标注」必然大面积「窗口未知」。主流 BYOK 客户端的做法是
 * 内置模型元数据表兜底 + 用户覆盖。本表只收录官方文档明确标注过窗口的
 * 主流模型（精确 id 匹配，不做前缀猜测），并标注来源与核对日期；
 * 拿不准的模型一律不收录，宁可未知也不给假窗口。
 *
 * 解析优先级（调用方负责手填保护，手填值不进本函数覆盖）：
 *   服务商 /models 标注（中转实际路由值，最鲜）
 *   > 已保存值（朋友绑定覆盖 / 服务商配置，此前回填落库）
 *   > 内置标注表（精确匹配）
 *   > 未知
 */

export type WindowSource = "stored" | "declared" | "builtin" | "manual";

export interface ResolvedWindow {
  window: number | null;
  source: WindowSource | null;
}

/** 内置表核对日期（官方文档口径；模型升级改窗口时更新此表与日期）。 */
export const BUILTIN_WINDOW_TABLE_DATE = "2026-12-23";

/**
 * 内置标注表：key 为小写模型 id，精确匹配。
 * 数值来源为各厂商官方模型文档标注的上下文长度（2026-12 核对）。
 */
const BUILTIN_MODEL_WINDOWS: Record<string, number> = {
  // OpenAI（官方文档：128K）
  "gpt-4o": 128000,
  "gpt-4o-mini": 128000,
  "gpt-4-turbo": 128000,
  "o1-mini": 128000,
  "openai/gpt-4o": 128000,
  // DeepSeek（官方文档：128K）
  "deepseek-chat": 128000,
  "deepseek-reasoner": 128000,
  "deepseek/deepseek-chat": 128000,
  "deepseek/deepseek-r1": 128000,
  // Anthropic（官方文档：200K）
  "anthropic/claude-3.5-sonnet": 200000,
  "claude-3-5-sonnet-latest": 200000,
  // Google Gemini（官方文档：1M）
  "gemini-2.0-flash": 1048576,
  "gemini-2.5-flash": 1048576,
  "gemini-2.5-pro": 1048576,
  // Kimi / Moonshot（型号即窗口档位）
  "moonshot-v1-8k": 8192,
  "moonshot-v1-32k": 32768,
  "moonshot-v1-128k": 131072,
  // 百度千帆（型号即窗口档位）
  "ernie-4.5-turbo-128k": 131072,
  "ernie-4.5-turbo-64k": 65536,
  "ernie-x1-turbo-32k": 32768,
  // 豆包 / 阶跃（型号即窗口档位）
  "doubao-pro-32k": 32768,
  "step-1-32k": 32768,
  // Groq 托管（Groq 文档标注）
  "llama-3.3-70b-versatile": 131072,
  "llama-3.1-8b-instant": 131072,
  "gemma2-9b-it": 8192,
  // Mistral（官方文档）
  "mistral-large-latest": 128000,
  "mistral-small-latest": 128000,
  "codestral-latest": 256000,
  // MiniMax（官方文档：1M）
  "minimax-text-01": 1000000,
  "minimax-m1": 1000000,
};

/** 内置表精确匹配（大小写不敏感、去首尾空白）；未收录返回 null，禁止前缀猜测。 */
export function builtinModelWindow(model: string | null | undefined): number | null {
  if (!model) return null;
  return BUILTIN_MODEL_WINDOWS[model.trim().toLowerCase()] ?? null;
}

function validWindow(v: number | null | undefined): number | null {
  return v != null && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * 窗口解析：服务商标注 > 已保存值 > 内置表 > 未知。
 * stored 为朋友绑定覆盖或服务商配置里已落库的窗口（手填/此前回填）；
 * declared 为本次 /models 拉取标注；model 用于内置表精确匹配。
 */
export function resolveModelWindow(args: {
  model: string | null | undefined;
  stored?: number | null;
  declared?: number | null;
}): ResolvedWindow {
  const declared = validWindow(args.declared);
  if (declared != null) return { window: declared, source: "declared" };
  const stored = validWindow(args.stored);
  if (stored != null) return { window: stored, source: "stored" };
  const builtin = builtinModelWindow(args.model);
  if (builtin != null) return { window: builtin, source: "builtin" };
  return { window: null, source: null };
}

/** 窗口来源的用户文案（条上/明细/绑定页共用，来源必须明示不冒充标注）。 */
export function windowSourceLabel(source: WindowSource | null): string {
  switch (source) {
    case "stored":
      return "已保存配置";
    case "declared":
      return "服务商标注";
    case "builtin":
      return `内置标注表（${BUILTIN_WINDOW_TABLE_DATE} 核对）`;
    case "manual":
      return "手动填写";
    default:
      return "未知";
  }
}

/**
 * 长文判定（1.0.18：长文单气泡不分条，前后端同口径）。
 * 命中任一即长文：正文 ≥160 字 / ≥5 行 / 含块级 Markdown 结构
 * （分隔线、标题、列表、代码围栏）。短闲聊仍按句分条。
 * 后端口径见 crates humanizer::is_long_form，改阈值两处同步。
 */
export const LONG_FORM_MIN_CHARS = 160;
export const LONG_FORM_MIN_LINES = 5;

export function isLongFormReply(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if ([...t].length >= LONG_FORM_MIN_CHARS) return true;
  const lines = t.split("\n");
  if (lines.filter((l) => l.trim() !== "").length >= LONG_FORM_MIN_LINES) return true;
  return lines.some((line) => {
    const l = line.trim();
    return (
      l.startsWith("```") ||
      /^(-{3,}|\*{3,}|_{3,})$/.test(l) ||
      /^#{1,6}\s+\S/.test(l) ||
      /^([-*+]|\d{1,3}[.)])\s+\S/.test(l)
    );
  });
}
