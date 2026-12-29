import { fmtDateShort, fmtTime } from "./format";

/** Times as a person would say them, in the reader's own time zone. */

export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const DAY_MS = 86_400_000;

function dayName(ms: number, now: number): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (ms >= midnight) return "Today";
  if (ms >= midnight - DAY_MS) return "Yesterday";
  if (ms >= midnight - 6 * DAY_MS) {
    return new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(ms);
  }
  return fmtDateShort(ms, TZ);
}

/** "Today", "Tuesday", "Nov 3", of a date written YYYY-MM-DD. */
export const dayOf = (date: string, now = Date.now()): string =>
  dayName(new Date(`${date}T12:00:00`).getTime(), now);

export const dayAndTime = (ms: number, now = Date.now()) =>
  `${dayName(ms, now)} ${fmtTime(ms, TZ)}`;

/** The shortest that still says when: "9:41 AM", "Tuesday", "Nov 3". */
export function shortWhen(ms: number, now = Date.now()): string {
  const day = dayName(ms, now);
  return day === "Today" ? fmtTime(ms, TZ) : day;
}

/** "8 s", "2 min", "1 h 5 min" */
export function lasted(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}

/** Things in the order given, under the day or month each belongs to. */
export function groupByDay<T>(
  items: T[],
  msOf: (item: T) => number,
  now = Date.now(),
): Array<{ label: string; items: T[] }> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const label = dayName(msOf(item), now);
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  return [...groups].map(([label, of]) => ({ label, items: of }));
}

/** Whole days from today to a date written YYYY-MM-DD, or to a moment. */
export function daysUntil(day: string | number, now = Date.now()): number {
  const to = typeof day === "number" ? new Date(day) : new Date(`${day}T12:00:00`);
  return Math.round((to.setHours(12, 0, 0, 0) - new Date(now).setHours(12, 0, 0, 0)) / DAY_MS);
}

/** "Today", "Tomorrow", "Friday", "Mar 14" */
export function comingDay(day: string | number, now = Date.now()): string {
  const days = daysUntil(day, now);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  const date = typeof day === "number" ? new Date(day) : new Date(`${day}T12:00:00`);
  return new Intl.DateTimeFormat(
    "en-US",
    days > 1 && days < 7 ? { weekday: "long" } : { month: "short", day: "numeric" },
  ).format(date);
}
