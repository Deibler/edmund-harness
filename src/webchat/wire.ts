/**
 * What crosses the wire between the harness and the website: the shapes the
 * daemon sends, the dashboard passes on and the browser reads. Types only, so
 * the browser bundle can share this file without any of the rest.
 */
import type { Topic } from "../topics/types.ts";

/** Where a message was written or read. */
export type Medium = "messages" | "website";

/** "you" is the person signed in. */
export type Speaker = "you" | "edmund";

/** The agent or the topic a message belongs to, by the name it had then. */
export type About = { kind: "agent" | "job" | "topic"; id: string; title: string };

export type ChatFileKind = "image" | "video" | "audio" | "file";

export type ChatFile = {
  name: string;
  kind: ChatFileKind;
  mime: string;
  bytes: number | null;
  /** Same-origin address, readable only with this person's session; null when
   *  the file is no longer kept. */
  url: string | null;
};

type ChatReaction = { label: string; mine: boolean };

export type ChatMessage = {
  id: string;
  /** The id the browser gave it when it was sent from there. */
  clientId: string | null;
  atMs: number;
  from: Speaker;
  text: string;
  /** A website reply keeps its Markdown; a text is shown exactly as it was sent. */
  format: "plain" | "markdown";
  medium: Medium;
  files: ChatFile[];
  reactions: ChatReaction[];
  replyTo: { from: Speaker; text: string } | null;
  /** The agent or topic it was written from. */
  about: About | null;
};

export type LivePhase = "thinking" | "working" | "responding";

export type LiveStep = { label: string; startedMs: number; endedMs: number | null };

/** A turn that is over: when he did what, which is its place among the messages. */
export type PastTurn = { id: string; startedMs: number; endedMs: number; steps: LiveStep[] };

/** One turn while it runs. */
export type LiveTurn = {
  id: string;
  startedMs: number;
  /** Where the reply will appear. */
  replyTo: Medium;
  phase: LivePhase;
  steps: LiveStep[];
  /** The reply so far, for a turn answering on the website. */
  text: string;
};

/** Which of the person's tasks something happened in; left out for the conversation itself. */
type InTask = { task?: string };

/** What the daemon reports about one conversation and its tasks as it happens. */
export type LiveEvent = InTask &
  (
    | /** `ended` is the turn that was running until now. */
    { type: "turn"; turn: LiveTurn | null; failed?: boolean; ended?: PastTurn }
    /** Replace everything after `from` characters of the reply so far. */
    | { type: "text"; id: string; from: number; text: string }
  );

/** A window someone opened for one thing. What is said in it is read like the conversation. */
export type Task = {
  id: string;
  title: string;
  /** The last thing said in it. */
  last: { atMs: number; from: Speaker; text: string };
  /** He has written since they last looked. */
  unread: boolean;
  closed: boolean;
};

export type WorkStatus = "waiting" | "running" | "done" | "failed" | "stopped";

/** Something done beside the conversation: by an agent, or one long step. */
export type WorkItem = {
  id: string;
  /** A step is one long thing he did himself, like drawing a picture. */
  kind: "agent" | "step";
  title: string;
  /** The job it is on with others, which has a page of its own. Without a name
   *  it is from before jobs had one. `about` is what the person gets of it. Null for an agent that works alone. */
  team: { id: string; title: string | null; about: string | null } | null;
  /** The topic it was for, where its own words say so. */
  topicId: string | null;
  /** The person's own task it was sent off from, if it was one. */
  task: string | null;
  /** What came of it, in a sentence. Null until it is known. */
  outcome: string | null;
  status: WorkStatus;
  /** For one that waits for another: when it is to start, as "Forecast finishes". */
  startsWhen: string | null;
  startedMs: number;
  endedMs: number | null;
};

export type Topics = {
  items: Topic[];
  /** Older messages are still being sorted: the first time takes a while. */
  sorting: boolean;
};

/** A stretch of a conversation, oldest first. */
export type ChatPage = {
  messages: ChatMessage[];
  /** What to ask for next to read further back; null at the beginning. */
  before: number | null;
  /** What he did on the way to them. */
  turns: PastTurn[];
};

/** Everything the dashboard adds to the daemon's events before the browser sees them. */
export type ServerEvent =
  | LiveEvent
  /** The latest page, sent once on connecting: whatever was missed is in it. */
  | { type: "page"; page: ChatPage }
  /** New and changed messages, and the ids of any that were unsent. */
  | ({ type: "messages"; messages: ChatMessage[]; gone: string[] } & InTask)
  | { type: "tasks"; tasks: Task[] }
  | { type: "work"; work: WorkItem[] }
  /** What each running agent is doing at this moment, by its id. */
  | { type: "doing"; doing: Record<string, string> }
  /** What the person has put away, by the browser's names for it. */
  | { type: "closed"; closed: string[] }
  | { type: "topics"; topics: Topics }
  /** Whether the daemon is there to answer. */
  | { type: "link"; up: boolean }
  /** This device was signed out from somewhere else. */
  | { type: "signed-out" };

/**
 * What the picture of a link to a job is drawn from. Whoever has the link can
 * see it, so it holds the title made for that and how the team stands: a
 * helper is the first letter of its name, and a copy of Edmund his star.
 */
export type JobPicture = {
  title: string;
  team: Array<{
    id: string;
    letter: string | null;
    startsWhen: string | null;
    startsAfter: string | null;
  }>;
};
