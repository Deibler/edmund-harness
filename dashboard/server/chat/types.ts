import type { VisibleJob } from "../../../src/cron/visible.ts";
import type { PlainWords } from "../../../src/webchat/plain/words.ts";
import type {
  ChatFileKind,
  ChatMessage,
  ChatPage,
  Speaker,
  Task,
  Topics,
  WorkItem,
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
  /** What Edmund asked for and what came back, for the operator only. */
  asked: string | null;
  result: string | null;
  /** What was said about it since. */
  messages: ChatMessage[];
};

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
