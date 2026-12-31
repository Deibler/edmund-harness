/** id belongs to the card. ref is the short, stable handle given to the voice. */
export type Alarm = {
  id: string;
  ref: string;
  name: string;
  durationMs: number;
  endsAtMs: number;
};

export function duration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  const mins = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return [
    mins && `${mins} minute${mins === 1 ? "" : "s"}`,
    (rest || !mins) && `${rest} second${rest === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function timerName(name: string): string {
  const label = name.trim().slice(0, 40);
  return /^(?:timer|kitchen|unnamed|default|\d+ (?:minutes?|seconds?))$/i.test(label) ? "" : label;
}

export function timerLabel(t: Alarm): string {
  if (t.name) return t.name;
  return t.durationMs % 60_000
    ? `${Math.ceil(t.durationMs / 1000)}-second`
    : `${t.durationMs / 60_000}-minute`;
}

export function timerNotes(timers: Alarm[], removed: Alarm[], now: number): string {
  const describe = (t: Alarm) =>
    `${t.ref}: ${t.name ? `${t.name}, ` : ""}${duration(t.durationMs)}`;
  const lines = timers.map((t) => {
    const left = t.endsAtMs - now;
    return left > 0
      ? `${describe(t)}, running, ${duration(left)} left`
      : `${describe(t)}, finished ${duration(-left)} ago, 0 seconds left`;
  });
  const notes = lines.length ? ["Timers now, oldest first", ...lines] : ["Timers now: none."];
  if (timers.length > 1)
    notes.push(
      'When name, length and state tie, call clear on one matching id to ask which one first. Only after their answer use by="choice". For all timers use by="all" on every clear.',
    );
  for (const t of removed) {
    const left = t.endsAtMs - now;
    notes.push(
      `${describe(t)}, removed, ${left > 0 ? `can restore with ${duration(left)} left` : "time is up"}`,
    );
  }
  return notes.join("\n");
}
