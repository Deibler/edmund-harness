import type { Page } from "../state/address";

/** What a search looks through. It starts with the page it was opened from. */
export type Scope = "all" | "messages" | "topics" | "tasks" | "files" | "reminders" | "memory";

const OF_PAGE: Partial<Record<Page, Scope>> = {
  conversation: "messages",
  topics: "topics",
  tasks: "tasks",
  files: "files",
  reminders: "reminders",
  memory: "memory",
};
export const scopeOf = (part: Page): Scope => OF_PAGE[part] ?? "all";

const WORDS: Record<Scope, string> = {
  all: "everything",
  messages: "messages",
  topics: "topics",
  tasks: "tasks",
  files: "files",
  reminders: "reminders",
  memory: "what he remembers",
};
export const wordsFor = (scope: Scope): string => WORDS[scope];
export const searchWords = (scope: Scope): string =>
  scope === "all" ? "Search" : `Search ${WORDS[scope]}`;
