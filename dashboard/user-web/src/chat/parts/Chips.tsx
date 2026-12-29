import type { ReactNode } from "react";

/** One of a few, in a row that scrolls where it does not fit. */
export function Chips<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (value: T) => void;
  options: ReadonlyArray<{ value: T; label: string; icon?: ReactNode; count?: number }>;
}) {
  if (options.length < 2) return null;
  return (
    <div className="chips">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
          {o.count === undefined ? null : <small className="tnum">{o.count}</small>}
        </button>
      ))}
    </div>
  );
}
