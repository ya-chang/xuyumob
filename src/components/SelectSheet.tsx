/**
 * 自绘下拉（1.0.13 定版、1.0.16 补齐组件本体）：底部抽屉 + 搜索 + 分组，
 * 全站零原生 <select>/<datalist>。触发钮显示当前项 label，点开抽屉选一项即关。
 */
import { useMemo, useState } from "react";
import { Sheet } from "./Sheet";

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  hint?: string;
}

export function SelectSheet(props: {
  title: string;
  ariaLabel?: string;
  triggerClassName?: string;
  testId?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const { title, ariaLabel, triggerClassName, testId, value, options, onChange, placeholder } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const current = options.find((o) => o.value === value);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q) || (o.group ?? "").toLowerCase().includes(q));
  }, [options, query]);
  const groups = useMemo(() => {
    const map = new Map<string, SelectOption[]>();
    for (const o of filtered) {
      const g = o.group ?? "";
      const list = map.get(g) ?? [];
      list.push(o);
      map.set(g, list);
    }
    return [...map.entries()];
  }, [filtered]);

  return (
    <>
      <button
        type="button"
        className={triggerClassName ?? "text-input pressable"}
        data-testid={testId}
        aria-label={ariaLabel ?? title}
        aria-haspopup="listbox"
        onClick={() => { setQuery(""); setOpen(true); }}
      >
        {current?.label ?? placeholder ?? "请选择"}
      </button>
      {open ? (
        <Sheet title={title} onClose={() => setOpen(false)} testId={testId ? `${testId}-sheet` : undefined}>
          {options.length > 8 ? (
            <input
              className="text-input"
              data-testid={testId ? `${testId}-search` : undefined}
              aria-label={`搜索${title}`}
              placeholder="搜索"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          <div role="listbox" aria-label={ariaLabel ?? title}>
            {groups.map(([group, list]) => (
              <div key={group || "_"} className="select-sheet__group">
                {group ? <p className="model-select__group-title">{group}</p> : null}
                {list.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    role="option"
                    aria-selected={o.value === value}
                    className="entry-row pressable"
                    data-testid={testId ? `${testId}-option-${o.value}` : undefined}
                    onClick={() => { onChange(o.value); setOpen(false); }}
                  >
                    <span>{o.label}</span>
                    {o.hint ? <span className="sheet__hint">{o.hint}</span> : null}
                    {o.value === value ? <span aria-hidden="true">✓</span> : null}
                  </button>
                ))}
              </div>
            ))}
            {filtered.length === 0 ? <p className="sheet__hint">没有匹配项</p> : null}
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
