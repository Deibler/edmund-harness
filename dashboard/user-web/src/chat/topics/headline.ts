import { comingDay, daysUntil } from "@/lib/time";
import type { Topic } from "@api/chat/types";

/** The one thing about a topic worth seeing from across the room. */
export type Headline = { value: string; unit?: string; label: string };

/** Days until the date that matters to it, while that is still to come. */
export function countdown({ day }: Pick<Topic, "day">, now = Date.now()): Headline | null {
  const days = day ? daysUntil(day.date, now) : -1;
  if (!day || days < 0) return null;
  return days > 1
    ? { value: String(days), unit: "days", label: day.label }
    : { value: comingDay(day.date, now), label: day.label };
}

/** A figure is read in one look. What is longer is a sentence, and the summary has those. */
const FIGURE_CHARS = 14;

/** That, or else the first figure they would look up. */
export function headline(topic: Topic, now = Date.now()): Headline | null {
  const fact = topic.facts.find((f) => f.value.length <= FIGURE_CHARS);
  return countdown(topic, now) ?? (fact ? { value: fact.value, label: fact.label } : null);
}
