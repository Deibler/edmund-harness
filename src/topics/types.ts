/** What a conversation has been about, matter by matter. Read by Edmund and by the website alike. */

export const TOPIC_AREAS = [
  "home",
  "work",
  "projects",
  "food",
  "health",
  "money",
  "travel",
  "people",
  "fun",
  "other",
] as const;
export type TopicArea = (typeof TOPIC_AREAS)[number];

export type TopicState = "waiting" | "open" | "finished";

/** What the conversation was about for a while, and may be again. */
export type Topic = {
  id: string;
  title: string;
  /** Where it stands, in a sentence written to the person. */
  summary: string;
  area: TopicArea;
  /** "waiting": Edmund asked something and has no answer yet. */
  state: TopicState;
  lastMs: number;
  /** The parts of the conversation it covers, oldest first: from and to, both included. */
  spans: Array<[number, number]>;
} & TopicDetail;

/** What is worth seeing about a topic without opening it. */
export type TopicDetail = {
  /** The few things they would look up: "Bookings open", "May 12, 9 am". */
  facts: Array<{ label: string; value: string }>;
  /** The next day that matters to it, as YYYY-MM-DD. */
  day: { label: string; date: string } | null;
  /** What they might say to go on with it, in their own words. */
  next: string | null;
};
