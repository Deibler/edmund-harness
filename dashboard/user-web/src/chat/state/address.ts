/**
 * The pages of the site, and how each is written in the address: its name, and
 * the one thing it is about.
 */

export const PAGES = [
  "home",
  "conversation",
  "topics",
  "topic",
  "said",
  "tasks",
  "task",
  "work",
  "job",
  "agent",
  "files",
  "file",
  "reminders",
  "memory",
  "note",
  "moment",
  "settings",
] as const;
export type Page = (typeof PAGES)[number];
/** `id` names the one thing a page is about: a topic, a task, an agent, a file, a moment. */
export type Place = { page: Page; id: string | null };

/** The part of the site a page belongs to: a topic is among the topics. */
const PART: Partial<Record<Page, Page>> = {
  topic: "topics",
  said: "topics",
  task: "tasks",
  work: "tasks",
  job: "tasks",
  agent: "tasks",
  file: "files",
  note: "memory",
  moment: "conversation",
};
export const partOf = (page: Page): Page => PART[page] ?? page;

/** Set like the conversation, but not his with them: what is said there is looked at (thread/ReadOnly.tsx). */
export const isReadOnly = (page: Page): boolean => isJob(page) || page === "said";

/** A job, or one helper on it: the same page, looking at all of them or at one. */
export const isJob = (page: Page): boolean => page === "job" || page === "agent";

/** The places to write to him: they share one field (shell/Talk.tsx). */
export const TALK = ["home", "conversation", "task"] as const;
export type TalkPage = (typeof TALK)[number];
export const isTalk = (page: Page): page is TalkPage => TALK.some((p) => p === page);

const TASK_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** An address someone changed by hand may not decode. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The page an address asks for. One about a thing that is not named is the page of all of them. */
export function readAddress(hash: string): Place {
  const [, name, id = ""] = /^#([^/]*)\/?(.*)$/.exec(hash) ?? [];
  const page = PAGES.find((p) => p === name) ?? "home";
  const unnamed = !id || (page === "task" && !TASK_ID.test(id));
  if (page in PART && unnamed) return { page: partOf(page), id: null };
  return { page, id: id ? decoded(id) : null };
}

export const addressOf = ({ page, id }: Place): string =>
  page === "home" ? "/" : `/#${page}${id ? `/${encodeURIComponent(id)}` : ""}`;

/** A link to a job has a path of its own, because the part after # is never sent and a preview has to be made of it. */
export function jobInPath(path: string): Place | null {
  const id = /^\/job\/([a-z0-9]+)$/.exec(path)?.[1];
  return id ? { page: "job", id } : null;
}

/** What signs somebody in, after the # of a link that was texted to them. */
export const keyInLink = (hash: string): string | null => /^#([\w-]{43})$/.exec(hash)?.[1] ?? null;

/** How places are written in the address, and read back. */
export type Addresses = {
  read: (path: string, hash: string) => Place;
  write: (at: Place) => string;
};

export const OWN: Addresses = { read: (_, hash) => readAddress(hash), write: addressOf };

/** What opens a group's page, after the # of its link and before the place in it. */
export const keyOfGroup = (hash: string): string | null =>
  /^#([\w-]{43})(?:\/|$)/.exec(hash)?.[1] ?? null;

/**
 * On a group's page every address has the key in it. Loaded again, kept, or
 * sent on to somebody else in the group, each of them opens what it shows.
 * A link comes to `/job/<id>`, and from there on everything is at `/group`:
 * a job nobody was given the link of has no address of its own.
 */
export const ofGroup = (key: string): Addresses => ({
  read: (path, hash) => jobInPath(path) ?? readAddress(`#${hash.slice(key.length + 2)}`),
  write: (at) => `/group#${key}${at.page === "home" ? "" : `/${addressOf(at).split("#")[1]}`}`,
});
