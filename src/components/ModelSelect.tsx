import { useEffect, useMemo, useRef, useState } from "react";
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

export function ModelSelect({ value, options, onChange, testId, placeholder }: ModelSelectProps) {
  const [open, setOpen] = useState(false);
  // filter=null 表示刚打开下拉、显示全部；打字后按输入过滤
  const [filter, setFilter] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const unique = useMemo(() => Array.from(new Set(options.filter(Boolean))), [options]);
  const filtered = useMemo(() => {
    const q = (filter ?? "").trim().toLowerCase();
    return q ? unique.filter((m) => m.toLowerCase().includes(q)) : unique;
  }, [unique, filter]);
  const groups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of filtered.slice(0, RENDER_CAP)) {
      const key = m.includes("/") ? m.slice(0, m.indexOf("/")) : "其他";
      const arr = map.get(key) ?? [];
      arr.push(m);
      map.set(key, arr);
    }
    return Array.from(map.entries());
  }, [filtered]);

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
          aria-label="模型"
          autoComplete="off"
          onFocus={() => {
            setFilter(null);
            setOpen(true);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setFilter(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
            if (e.key === "Enter" && open && filtered.length > 0) {
              e.preventDefault();
              pick(filtered[0]);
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
        <div className="model-select__panel" role="listbox" data-testid={testId ? `${testId}-panel` : undefined}>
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
                {models.map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="option"
                    aria-selected={m === value}
                    className={`model-select__item ${m === value ? "model-select__item--active" : ""}`}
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
