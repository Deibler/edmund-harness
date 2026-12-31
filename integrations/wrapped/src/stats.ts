import { easternDateTime } from "../../../src/util/clock.ts";

export type Line = { id: number; at: number; text: string; fromMe: boolean };

const dayMs = 86400000;
const span = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / dayMs + 1;
const peak = (values: number[]) => values.indexOf(Math.max(...values));
const buckets = (n: number) => Array<number>(n).fill(0);

// Only the messages already included in the displayed count enter this pass.
// Store aggregates on the page. No individual timestamps, senders or word lists.
export function activityStats(messages: Line[], days: string[], through: string) {
  const byDate = new Map(days.map((day) => [day, 0]));
  const months = buckets(12);
  const weekdays = buckets(7);
  const hours = buckets(24);
  const calendar = new Map<number, string>();
  let words = 0;
  let questions = 0;
  for (const m of messages) {
    // US Eastern offsets change at a whole UTC hour, including the repeated
    // hour in November. Format once per occupied hour.
    const key = Math.floor(m.at / 3600000);
    let stamp = calendar.get(key);
    if (!stamp) {
      stamp = easternDateTime(new Date(m.at));
      calendar.set(key, stamp);
    }
    const day = stamp.slice(0, 10);
    byDate.set(day, (byDate.get(day) ?? 0) + 1);
    const hour = Number(stamp.slice(11, 13));
    hours[hour] = hours[hour]! + 1;
    words += m.text.match(/[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/gu)?.length ?? 0;
    if (/[?？]/u.test(m.text)) questions++;
  }
  let longest = 0;
  let run = 0;
  let streakStart = "";
  let streakEnd = "";
  let peakDay = "";
  for (const [i, day] of days.entries()) {
    const n = byDate.get(day)!;
    const month = Number(day.slice(5, 7)) - 1;
    const dow = (new Date(day).getUTCDay() + 6) % 7;
    months[month] = months[month]! + n;
    weekdays[dow] = weekdays[dow]! + n;
    if (n > (byDate.get(peakDay) ?? 0)) peakDay = day;
    run = i > 0 && span(days[i - 1]!, day) === 2 ? run + 1 : 1;
    if (run > longest) {
      longest = run;
      streakStart = days[i - run + 1]!;
      streakEnd = day;
    }
  }
  const windowDays = span(days[0]!, through);
  const sorted = [...byDate.values()].sort((a, b) => a - b);
  const median =
    (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
  return {
    words,
    questions,
    median,
    windowDays,
    longest,
    streakStart,
    streakEnd,
    peakDay,
    peakCount: byDate.get(peakDay)!,
    months,
    weekdays,
    hours,
    peakMonth: peak(months),
    peakHour: peak(hours),
    peakWeekday: peak(weekdays),
    messagesPerDay: messages.length / days.length,
    messagesPerWeek: (messages.length * 7) / windowDays,
    daysPerWeek: (days.length * 7) / windowDays,
    wordsPerMessage: words / messages.length,
  };
}
