export function greeting(hour: number): string {
  if (hour >= 4 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 18) return "Good afternoon";
  return "Good evening";
}

export const today = (now = Date.now()): string =>
  new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" }).format(now);

/** What they are called to their face. */
export const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? name;
