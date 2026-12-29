import { daysUntil } from "@/lib/time";

const part = (ms: number, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", options).format(ms);

/** A day as a leaf of a calendar: by its weekday in the week to come, and by its month after that. */
export function DayMark({ ms }: { ms: number }) {
  const days = daysUntil(ms);
  return (
    <span className="day-mark tnum" data-today={days === 0 || undefined}>
      <span>{part(ms, days < 7 ? { weekday: "short" } : { month: "short" })}</span>
      <strong>{part(ms, { day: "numeric" })}</strong>
    </span>
  );
}
