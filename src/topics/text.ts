import { easternDate } from "../util/clock.ts";
import type { Topic } from "./types.ts";

/** A topic in words, for the model. */

const STANDING = {
  waiting: "you asked and have no answer yet",
  open: "open",
  finished: "finished",
} as const;

const lastTalked = (t: Topic, now: number): string => {
  const day = easternDate(new Date(t.lastMs));
  return day === easternDate(new Date(now)) ? "earlier today" : day;
};

/** In a list of names. */
export const topicName = (t: Topic): string =>
  t.state === "waiting" ? `${t.title} (you asked, no answer yet)` : t.title;

/** On one line: "Shed roof (open, 2026-12-20): the parts list is ready." */
export const topicLine = (t: Topic, now: number): string =>
  `${t.title} (${STANDING[t.state]}, ${lastTalked(t, now)}): ${t.summary}`;

/** With what is worth knowing about it. */
export function topicInFull(t: Topic, now: number): string {
  const facts = [
    ...t.facts.map((f) => `${f.label}: ${f.value}`),
    ...(t.day ? [`${t.day.label}: ${t.day.date}`] : []),
  ];
  return [topicLine(t, now), ...(facts.length > 0 ? [`${facts.join("; ")}.`] : [])].join(" ");
}
