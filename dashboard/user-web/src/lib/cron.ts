const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const every = (field: string): number => Number(/^\*\/(\d+)$/.exec(field)?.[1] ?? 0);
const listed = (words: string[]): string =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

function ordinal(n: number): string {
  const teen = n % 100 > 10 && n % 100 < 14;
  return `${n}${(!teen && ["", "st", "nd", "rd"][n % 10]) || "th"}`;
}

/** "9:00 AM", or both of "8:00 AM and 8:00 PM". Null for hours that are not named one by one. */
function timesOf(minute: string, hour: string): string | null {
  if (!/^\d+$/.test(minute) || !/^\d+(,\d+)*$/.test(hour)) return null;
  const said = (h: number) => `${h % 12 || 12}:${minute.padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return listed(hour.split(",").map((h) => said(Number(h))));
}

function daysOf(field: string): string | null {
  if (field === "1-5") return "weekdays";
  if (field === "0,6" || field === "6,0") return "weekends";
  if (!/^[0-7](,[0-7])*$/.test(field)) return null;
  return `every ${listed(field.split(",").map((d) => DAYS[Number(d) % 7]!))}`;
}

/** Which days it comes back on, or null when a few words cannot say it. */
function daysWords(day: string, month: string, weekday: string): string | null {
  const anyMonth = month === "*";
  if (day === "*" && anyMonth) return weekday === "*" ? "daily" : daysOf(weekday);
  if (weekday !== "*" || !/^\d+$/.test(day)) return null;
  if (anyMonth) return `monthly on the ${ordinal(Number(day))}`;
  const name = /^\d+$/.test(month) ? MONTHS[Number(month) - 1] : undefined;
  return name ? `every year on ${name} ${Number(day)}` : null;
}

/** When a job comes back, as a person would say it. The expression itself is never shown. */
export function cronWords(expr: string): string {
  const [minute = "", hour = "", day = "", month = "", weekday = ""] = expr.trim().split(/\s+/);
  const days = daysWords(day, month, weekday);
  const times = timesOf(minute, hour);
  if (days && times) return `${days} at ${times}`;
  if (days === "daily") {
    if (hour === "*" && every(minute)) return `every ${every(minute)} minutes`;
    if (every(hour) > 1) return `every ${every(hour)} hours`;
    if (hour === "*" && /^\d+$/.test(minute)) return "every hour";
  }
  return days && days !== "daily" ? days : "again and again";
}
