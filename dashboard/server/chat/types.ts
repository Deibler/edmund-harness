import type { VisibleJob } from "../../../src/cron/visible.ts";
import type { PlainWords } from "../../../src/webchat/plain/words.ts";
import type {
  ChatFile,
  ChatFileKind,
  ChatMessage,
  ChatPage,
  Speaker,
  Task,
  Topics,
  WorkItem,
  WorkStatus,
} from "../../../src/webchat/wire.ts";

/** What the website's server answers with; the browser imports these same types. */

export type * from "../../../src/topics/types.ts";
export type * from "../../../src/webchat/wire.ts";

/** Everything the first screen needs, in one answer. */
export type StartData = {
  name: string;
  /** They have been shown around. */
  welcomed: boolean;
  page: ChatPage;
  tasks: Task[];
  work: WorkItem[];
  topics: Topics;
  closed: string[];
  limits: { uploadBytes: number; messageChars: number };
};

export type LibraryItem = {
  id: string;
  name: string;
  kind: ChatFileKind | "page";
  /** Edmund made it, or the person sent it. */
  origin: "made" | "sent";
  bytes: number | null;
  atMs: number;
  url: string;
};

/** One thing an agent said or did, or was told while it worked. */
export type AgentEntry =
  | { at: number; kind: "said" | "told"; text: string }
  | { at: number; kind: "did"; label: string; on: string | null };
/** The part of an agent's record that comes after what the page already has. */
export type AgentRecord = { entries: AgentEntry[]; total: number };

/** One agent, for the page it is watched on. */
export type AgentPage = {
  item: WorkItem;
  /** The job it is on, which is the page it is shown in. Null for one from before there were jobs. */
  job: string | null;
  /** What Edmund asked for and what came back, for the operator only. */
  asked: string | null;
  result: string | null;
  /** What was said about it since. */
  messages: ChatMessage[];
};

/** Where a helper on a job stands. */
export type HelperState =
  /** It starts when something else has happened. */
  | "held"
  /** As many are running as may. */
  | "queued"
  | "starting"
  | "working"
  /** It asked something, and goes on with its best guess meanwhile. */
  | "asking"
  | "stuck"
  | "done"
  | "failed"
  | "stopped";

export type JobHelper = {
  id: string;
  name: string;
  /** What it answers for. */
  role: string | null;
  /** It began as a copy of Edmund, with the conversation in mind. */
  copy: boolean;
  state: HelperState;
  /** What it says it is doing, or else the kind of step it is at. */
  doing: string | null;
  /** What it was held back for, as "Forecast finishes", and the helper that is. */
  startsWhen: string | null;
  startsAfter: string | null;
  startedMs: number;
  /** When it was last heard from, while it works. */
  heardMs: number;
  endedMs: number | null;
  /** Why it did not finish. */
  why: string | null;
};

/** One line of a job's channel. */
export type JobLine = {
  id: string;
  at: number;
  /** "edmund", "you", a helper's id, or null for what happened by itself. */
  from: string | null;
  /** The one helper it was for. */
  to: string | null;
  kind: "said" | "finding" | "question" | "stuck" | "decision" | "redirect" | "result" | "event";
  text: string;
  /** What stands behind it: evidence, a best guess, what would help, why, what was not checked. */
  more: string | null;
  /** Where a finding is from. */
  source: string | null;
  /** The line it answers. */
  answers: string | null;
  /** It asks for something nobody has given it yet. */
  unanswered: boolean;
  /** Edmund marked it as wrong, and why. */
  wrong: string | null;
};

/** Something Edmund set to happen by itself on a job. */
export type JobTrigger = {
  /** The helper it starts, if that is what it does. */
  starts: string | null;
  text: string;
  state: "set" | "fired" | "never";
};

/** What a helper handed in. */
export type JobResult = {
  helper: string;
  at: number;
  text: string;
  /** What it says it did not check. */
  unchecked: string;
  /** Those that are kept with the conversation. */
  files: ChatFile[];
};

/** A job, for the page it is watched on. */
export type JobPage = {
  id: string;
  title: string;
  /** What they get in the end. */
  outcome: string | null;
  /** What came of it, in a sentence, once it is known. */
  summary: string | null;
  /** The person's own task it was started from, if it was one. */
  task: string | null;
  startedMs: number;
  endedMs: number | null;
  /** How it ended, or that it has not. */
  status: WorkStatus;
  /** Whether what was said is shown, and the channel can be written in: the operator's own jobs. */
  full: boolean;
  helpers: JobHelper[];
  lines: JobLine[];
  triggers: JobTrigger[];
  /** The latest first. */
  results: JobResult[];
};
/** A job read again: nothing but its tag when nothing on it has changed. */
export type JobRead = { tag: string; job: JobPage | null };

/** What Edmund is doing for a group, for the page anyone in it can open. */
export type GroupPage = {
  /** What the group is called, if somebody named it. */
  name: string | null;
  work: WorkItem[];
  /** What each running agent is at, by its id. */
  doing: Record<string, string>;
};
export type GroupRead = { tag: string; page: GroupPage | null };

/** Something set for later, with what it is in plain words once that is known. */
export type Scheduled = VisibleJob & { plain: PlainWords | null };

/** One thing Edmund remembers, in plain words and in his own. */
export type Note = {
  id: string;
  /** Empty until it has been put in plain words, and `line` is then his own. */
  title: string;
  line: string;
  /** As he wrote it. */
  exact: string;
  status: "decided" | "ruled-out" | "told" | "done" | null;
  /** YYYY-MM-DD. */
  date: string | null;
};
export type NoteShelf = { id: string; title: string; notes: Note[] };

export type TopicThread = { messages: ChatMessage[] };

export type SignIn = {
  id: string;
  label: string;
  madeMs: number;
  seenMs: number;
  current: boolean;
};

/** `task`: the window it was said in, when that was not the conversation. */
export type SearchHit = {
  id: string;
  atMs: number;
  from: Speaker;
  text: string;
  task: string | null;
};

/** One sheet of a spreadsheet as text, for a look at it. */
export type SheetPage = {
  name: string;
  rows: string[][];
  /** There is more in the file than is shown. */
  more: boolean;
};

export type Uploaded = { id: string; name: string; bytes: number };
