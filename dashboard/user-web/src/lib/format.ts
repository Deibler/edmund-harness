import type { Job } from "@/types";
import { cronWords } from "./cron";

export function fmtLocal(ms: number | null | undefined, tz: string): string {
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function fmtDay(ms: number | null | undefined, tz: string): string {
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(ms));
  } catch {
    return "—";
  }
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `$${n.toFixed(2)}`;
}

/** Cents matter for a generation: "$0.0686" under a dollar, "$3.20" above. */
export function moneyExact(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (Math.abs(n) >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00")}`;
}

/** "Sep 2" — with the year once it is not this year. */
export function fmtDateShort(ms: number, tz: string): string {
  try {
    const d = new Date(ms);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    }).format(d);
  } catch {
    return "—";
  }
}

/** "12:43 PM" */
export function fmtTime(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return "—";
  }
}

/** "12 PM" — when only the hour is known. */
export function fmtHour(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric" }).format(new Date(ms));
  } catch {
    return "—";
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** When a job is, in words. */
export const jobTime = ({ schedule, nextFireMs }: Job, tz: string): string =>
  schedule.kind === "once"
    ? `once, ${fmtLocal(schedule.atMs, tz)}`
    : `${cronWords(schedule.expr)}, next ${fmtLocal(nextFireMs, tz)}`;

/** An emoji, with what colours it or joins it to the next. */
const PICTURE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)(?:\p{Emoji_Modifier}|\uFE0F|\u200D)*/gu;

/** What was written, without the marks that shape it or its pictures: for a line that is only words. */
export const plainWords = (text: string): string =>
  text
    .replace(/```\w*|[*_`#>|]/g, "")
    .replace(PICTURE, "")
    .trim();
