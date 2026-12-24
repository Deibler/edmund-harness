import { shortWhen } from "@/lib/time";
import type { Topic, TopicArea } from "@api/chat/types";

export const AREAS: Record<TopicArea, string> = {
  home: "Home",
  work: "Work",
  projects: "Projects",
  food: "Food",
  health: "Health",
  money: "Money",
  travel: "Travel",
  people: "People",
  fun: "Fun",
  other: "Other",
};

/** What to go on with: first what waits for an answer, then the latest. */
export const toPickUp = (topics: Topic[], most: number): Topic[] => {
  const open = topics.filter((t) => t.state !== "finished");
  const waiting = (t: Topic) => (t.state === "waiting" ? 0 : 1);
  return open.sort((a, b) => waiting(a) - waiting(b)).slice(0, most);
};

export const topicWhen = (t: Topic): string =>
  t.state === "waiting" ? "Your turn" : shortWhen(t.lastMs);
