import type { StartData, Task, Topics, WorkItem } from "@api/chat/types";
import { get, post, whenSignedOut } from "./api";
import { clearResources } from "./resource";
import { createStore, useStore } from "./store";
import { EMPTY, type Thread, withLatestPage } from "./thread";

/** Everything the page knows, in one place. */
export type Session = {
  phase: "loading" | "signed-out" | "unreachable" | "ready";
  name: string;
  /** They have been shown around, now or on an earlier visit. */
  welcomed: boolean;
  limits: StartData["limits"];
  /** The conversation. */
  thread: Thread;
  tasks: Task[];
  /** What is said in each task, as far as it has been read (state/tasks.ts). */
  inTasks: Record<string, Thread>;
  /** What agents do and did. */
  work: WorkItem[];
  /** What each running agent is doing, by its id. */
  doing: Record<string, string>;
  topics: Topics;
  /** What they have put away (state/closing.ts). */
  closed: string[];
  /** On the page of a group (src/group/), which: there everything is looked at and nothing can be done. */
  group: { name: string | null } | null;
  /** Whether Edmund is there to answer. */
  up: boolean;
  /** Whether the site itself can be reached. */
  connected: boolean;
};

const NOTHING = {
  name: "",
  welcomed: true,
  thread: EMPTY,
  tasks: [],
  inTasks: {},
  work: [],
  doing: {},
  topics: { items: [], sorting: false },
  closed: [],
  group: null,
};

export const session = createStore<Session>({
  ...NOTHING,
  phase: "loading",
  limits: { uploadBytes: 0, messageChars: 0 },
  up: true,
  connected: true,
});

export const useSession = <P>(pick: (s: Session) => P): P => useStore(session, pick);

/** The conversation, or what is said in one task. */
export const threadOf = (s: Session, task: string | null): Thread =>
  task === null ? s.thread : (s.inTasks[task] ?? EMPTY);

/** He is at work for them, here or in a task. */
export const isWorking = (s: Session): boolean =>
  s.thread.turn !== null || Object.values(s.inTasks).some((t) => t.turn !== null);

export function updateThread(task: string | null, change: (t: Thread) => Thread): void {
  const now = session.get();
  const before = threadOf(now, task);
  const thread = change(before);
  if (thread === before) return;
  session.set(task === null ? { thread } : { inTasks: { ...now.inTasks, [task]: thread } });
}

const SIGNED_IN = "signed-in";

/** Only that someone was, so the page can be drawn before the server has answered. */
function remember(here: boolean): void {
  try {
    if (here) localStorage.setItem(SIGNED_IN, "yes");
    else localStorage.removeItem(SIGNED_IN);
  } catch {
    // Private browsing: a plain page stands there for the moment instead.
  }
}
export function wasSignedIn(): boolean {
  try {
    return localStorage.getItem(SIGNED_IN) !== null;
  } catch {
    return false;
  }
}

/** Forget everything that was on screen. */
export function signedOut(): void {
  clearResources();
  session.set({ ...NOTHING, phase: "signed-out" });
  remember(false);
}

whenSignedOut(signedOut);

/** `signedIn` just now: what this browser was told before that is of no use (server/chat/app.ts). */
export async function start(signedIn = false): Promise<void> {
  try {
    const { page, ...data } = await get<StartData>(signedIn ? "/start?signed-in" : "/start");
    // Together: a page shown before its messages would be a page that jumps.
    session.set({ ...data, phase: "ready", thread: withLatestPage(session.get().thread, page) });
    remember(true);
  } catch {
    if (session.get().phase === "loading") session.set({ phase: "unreachable" });
  }
}

/** They know their way around: do not offer to show them again. */
export function setWelcomed(): void {
  if (session.get().welcomed) return;
  session.set({ welcomed: true });
  void post("/welcomed").catch(() => {});
}
