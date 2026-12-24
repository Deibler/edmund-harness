import type { ReactNode } from "react";

/** One line of the menu: a place, a task or a topic, with a word at its end. */
export function RailRow({
  icon,
  note,
  active,
  under,
  waiting,
  tour,
  onClick,
  close,
  children,
}: {
  icon?: ReactNode;
  note?: ReactNode;
  active: boolean;
  /** One of the things that belong to the row over it. */
  under?: boolean;
  /** It is their turn. */
  waiting?: boolean;
  /** Its name in the tour (welcome/steps.ts). */
  tour?: string;
  onClick?: () => void;
  /** What closes it, on a row someone can be done with. */
  close?: ReactNode;
  children: ReactNode;
}) {
  const row = (
    <button
      type="button"
      disabled={!onClick}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      data-tour={tour}
      data-under={under || undefined}
      className="rail-row"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {note ? (
        <span className="note tnum" data-waiting={waiting || undefined}>
          {note}
        </span>
      ) : null}
    </button>
  );
  return close ? (
    <div className="rail-item">
      {row}
      {close}
    </div>
  ) : (
    row
  );
}
