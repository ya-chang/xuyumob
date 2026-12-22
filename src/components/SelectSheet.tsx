import { useMemo, useState } from "react";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

/**
 * 自绘选择器（1.0.13 全项目规矩：禁止系统 select / 原生弹窗）。
 * 形态与 ModelSelect 一致：触发行 + 底部抽屉，抽屉内搜索实时过滤、
 * 可选分组、选中蓝字打勾、长名单行省略号。
 */
export interface SelectSheetOption {
  value: string;
  label: string;
  sub?: string;
  group?: string;
}

interface SelectSheetProps {
  value: string;
  options: SelectSheetOption[];
  onChange: (value: string) => void;
  title: string;
  testId?: string;
  placeholder?: string;
  triggerClassName?: string;
  ariaLabel?: string;
}

export function SelectSheet({
  value,
  options,
  onChange,
  title,
  testId,
  placeholder,
  triggerClassName,
  ariaLabel,
}: SelectSheetProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const current = options.find((o) => o.value === value);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? options.filter(
          (o) => o.label.toLowerCase().includes(q) || (o.sub ?? "").toLowerCase().includes(q),
        )
      : options;
  }, [options, query]);
  const groups = useMemo(() => {
    const map = new Map<string, SelectSheetOption[]>();
    for (const o of filtered) {
      const key = o.group ?? "";
      const arr = map.get(key) ?? [];
      arr.push(o);
      map.set(key, arr);
    }
    return Array.from(map.entries());
  }, [filtered]);

  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
    setQuery("");
  };

  return (
    <>
      <button
        type="button"
        className={`select-sheet__trigger ${triggerClassName ?? ""}`}
        data-testid={testId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel ?? title}
        onClick={() => setOpen(true)}
      >
        <span className="select-sheet__value">{current?.label ?? placeholder ?? "请选择"}</span>
        <Icon name="chevron-down" size={18} />
      </button>
      {open ? (
        <Sheet title={<>{title}</>} onClose={() => setOpen(false)} testId={testId ? `${testId}-sheet` : undefined}>
          <div className="select-sheet__search">
            <Icon name="search" size={16} />
            <input
              className="select-sheet__search-input"
              value={query}
              placeholder={`共 ${options.length} 项，输入可搜索`}
              aria-label="搜索选项"
              data-autofocus="true"
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="select-sheet__list" role="listbox" aria-label={title}>
            {filtered.length === 0 ? (
              <div className="model-select__empty">没有匹配的选项</div>
            ) : (
              groups.map(([group, opts]) => (
                <div key={group || "_"} className="model-select__group">
                  {group ? <div className="model-select__group-title">{group}</div> : null}
                  {opts.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      role="option"
                      aria-selected={o.value === value}
                      className={`select-sheet__item ${o.value === value ? "select-sheet__item--active" : ""}`}
                      data-testid={testId ? `${testId}-option` : undefined}
                      data-value={o.value}
                      onClick={() => pick(o.value)}
                    >
                      <span className="select-sheet__item-text">
                        <span className="select-sheet__item-name">{o.label}</span>
                        {o.sub ? <small>{o.sub}</small> : null}
                      </span>
                      {o.value === value ? <Icon name="check" size={16} /> : null}
                    </button>
                  ))}
                </div>
              ))
            )}
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
