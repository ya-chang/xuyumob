import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";

// 自绘模型下拉（替代原生 datalist：安卓 WebView 里 datalist 是全屏原生列表，
// 98 个模型没法搜、样式也与定版不一致）。输入框可搜索过滤也可手动输入，
// 下拉按「/」前前缀分组、内部滚动、点选回填。
interface ModelSelectProps {
  value: string;
  options: string[];
  onChange: (model: string) => void;
  testId?: string;
  placeholder?: string;
}

const RENDER_CAP = 200;

/** 1.0.12：按厂商真分组——先看「/」前前缀，再看模型名关键词；识别不了才进「其他」。
 *  中转站模型多为裸名（MiniMax-M1/gpt-5/claude-…），旧逻辑只认「/」导致 98 个全归其他。 */
const VENDOR_RULES: Array<{ label: string; test: RegExp }> = [
  { label: "OpenAI", test: /(^|[/_-])(gpt|o1|o3|o4|chatgpt|openai|codex|text-embedding|dall-e|whisper|tts-)/ },
  { label: "Claude", test: /claude|anthropic/ },
  { label: "Gemini", test: /gemini|gemma|google/ },
  { label: "DeepSeek", test: /deepseek/ },
  { label: "通义千问 Qwen", test: /qwen|qwq|qvq|tongyi/ },
  { label: "GLM 智谱", test: /(^|[/_-])glm|chatglm|zhipu/ },
  { label: "MiniMax", test: /minimax|abab/ },
  { label: "Kimi 月之暗面", test: /kimi|moonshot/ },
  { label: "豆包 Doubao", test: /doubao|seed-|bytedance|volcengine|ark-/ },
  { label: "Llama", test: /llama|meta-llama/ },
  { label: "Mistral", test: /mistral|mixtral|codestral|ministral/ },
  { label: "Grok", test: /grok|xai/ },
  { label: "文心 ERNIE", test: /ernie|wenxin|baidu/ },
  { label: "混元 Hunyuan", test: /hunyuan|tencent/ },
  { label: "讯飞星火", test: /spark|iflytek|xinghuo/ },
  { label: "阶跃 Step", test: /(^|[/_-])step-|stepfun/ },
  { label: "百川 Baichuan", test: /baichuan/ },
  { label: "零一 Yi", test: /(^|[/_-])yi-|01-ai/ },
  { label: "Cohere", test: /command-|cohere|embed-(english|multilingual)/ },
  { label: "Perplexity", test: /sonar|perplexity|pplx/ },
];
const VENDOR_ORDER = new Map(VENDOR_RULES.map((r, i) => [r.label, i]));

export function modelGroupOf(model: string): string {
  const m = model.toLowerCase();
  for (const rule of VENDOR_RULES) {
    if (rule.test.test(m)) return rule.label;
  }
  // 带「/」且前缀像厂商名（非纯数字/版本）时用前缀兜底分组
  if (m.includes("/")) {
    const prefix = m.slice(0, m.indexOf("/")).trim();
    if (prefix && !/^\d/.test(prefix)) return prefix;
  }
  return "其他";
}

export function ModelSelect({ value, options, onChange, testId, placeholder }: ModelSelectProps) {
  const [open, setOpen] = useState(false);
  // filter=null 表示刚打开下拉、显示全部；打字后按输入过滤
  const [filter, setFilter] = useState<string | null>(null);
  // 键盘高亮项（filtered 下标，-1=无）；选项退出 Tab 序，方向键移动、Enter 选高亮
  const [activeIdx, setActiveIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const optionId = (idx: number) => `${listId}-opt-${idx}`;

  const unique = useMemo(() => Array.from(new Set(options.filter(Boolean))), [options]);
  const filtered = useMemo(() => {
    const q = (filter ?? "").trim().toLowerCase();
    return q ? unique.filter((m) => m.toLowerCase().includes(q)) : unique;
  }, [unique, filter]);
  const groups = useMemo(() => {
    const map = new Map<string, Array<{ model: string; idx: number }>>();
    filtered.slice(0, RENDER_CAP).forEach((m, idx) => {
      const key = modelGroupOf(m);
      const arr = map.get(key) ?? [];
      arr.push({ model: m, idx });
      map.set(key, arr);
    });
    // 已知厂商按规则序、未知前缀居中、「其他」永远最后
    return Array.from(map.entries()).sort(([a], [b]) => {
      const rank = (k: string) => (k === "其他" ? 999 : VENDOR_ORDER.get(k) ?? 500);
      return rank(a) - rank(b) || a.localeCompare(b);
    });
  }, [filtered]);
  const visibleCount = Math.min(filtered.length, RENDER_CAP);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent | TouchEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("touchstart", onDoc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("touchstart", onDoc);
    };
  }, [open ]);

  const pick = (m: string) => {
    onChange(m);
    setFilter(null);
    setActiveIdx(-1);
    setOpen(false);
  };

  return (
    <div className="model-select" ref={rootRef}>
      <div className="model-select__box">
        <input
          className="field__input model-select__input"
          value={value}
          placeholder={placeholder ?? "搜索或手动输入模型名"}
          data-testid={testId}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && activeIdx >= 0 ? optionId(activeIdx) : undefined}
          aria-label="模型"
          autoComplete="off"
          onFocus={() => {
            setFilter(null);
            setActiveIdx(-1);
            setOpen(true);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setFilter(e.target.value);
            setActiveIdx(-1);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // 只关下拉，不冒泡到 Sheet 的 Esc 把整张抽屉一起关掉
              if (open) e.stopPropagation();
              setOpen(false);
              setActiveIdx(-1);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (!open) {
                setFilter(null);
                setOpen(true);
                setActiveIdx(0);
              } else if (visibleCount > 0) {
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setActiveIdx((cur) =>
                  cur < 0
                    ? delta > 0
                      ? 0
                      : visibleCount - 1
                    : (cur + delta + visibleCount) % visibleCount,
                );
              }
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing && open && filtered.length > 0) {
              e.preventDefault();
              pick(filtered[activeIdx >= 0 ? activeIdx : 0]);
            }
          }}
        />
        <button
          type="button"
          className="model-select__toggle"
          aria-label={open ? "收起模型列表" : "展开模型列表"}
          data-testid={testId ? `${testId}-toggle` : undefined}
          onClick={() => {
            setFilter(null);
            setOpen((v) => !v);
          }}
        >
          <Icon name="chevron-down" size={18} />
        </button>
      </div>
      {open ? (
        <div className="model-select__panel" role="listbox" id={listId} aria-label="可用模型" data-testid={testId ? `${testId}-panel` : undefined}>
          <div className="model-select__meta">
            {filter?.trim()
              ? `匹配 ${filtered.length} / 共 ${unique.length} 个模型`
              : `共 ${unique.length} 个模型，输入可搜索`}
          </div>
          {filtered.length === 0 ? (
            <div className="model-select__empty">
              没有匹配的模型，当前输入可直接作为模型名使用
            </div>
          ) : (
            groups.map(([group, models]) => (
              <div key={group} className="model-select__group">
                {groups.length > 1 ? <div className="model-select__group-title">{group}</div> : null}
                {models.map(({ model: m, idx }) => (
                  <button
                    key={m}
                    id={optionId(idx)}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={m === value}
                    className={`model-select__item ${m === value || idx === activeIdx ? "model-select__item--active" : ""}`}
                    data-testid={testId ? `${testId}-option` : undefined}
                    data-model={m}
                    onClick={() => pick(m)}
                  >
                    <span className="model-select__item-name">{m}</span>
                    {m === value ? <Icon name="check" size={16} /> : null}
                  </button>
                ))}
              </div>
            ))
          )}
          {filtered.length > RENDER_CAP ? (
            <div className="model-select__empty">只显示前 {RENDER_CAP} 个，输入关键词缩小范围</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
