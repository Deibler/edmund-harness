import type { ChangeClock } from "./clock.ts";
import { type Conversation, conversationOf } from "./conversation.ts";
import { stillAdmitted } from "./guard.ts";
import { TaskFeed } from "./live-tasks.ts";
import { type OpenPages, WATCHED } from "./open-pages.ts";
import type { ChatParts } from "./parts.ts";
import { couldNot, safely } from "./safely.ts";
import { tasksOf } from "./task-list.ts";
import { topicsOf } from "./topic-list.ts";
import type { ChatMessage, LiveEvent, ServerEvent } from "./types.ts";

/**
 * One open page, kept up to date over one connection (server-sent events).
 *
 * Three things feed it: the messages, read again when either database
 * changes; the running turn, passed on from the daemon as it happens; and what
 * stands beside the conversation: the tasks opened there, the agents at work
 * and the topics. The page is told what changed and nothing else.
 */

const BESIDE_EVERY_MS = 1_500;
const CHECK_EVERY_MS = 5_000;
const HEARTBEAT_MS = 15_000;
const RECONNECT_MS = 1_500;
/** Events waiting for a page that stopped reading, before it is let go to reconnect. */
const BACKLOG = 2_000;

export type LiveParts = ChatParts & { clock: ChangeClock; pages: OpenPages };
type Who = { id: string; sessionKey: string };

export function openLive(parts: LiveParts, device: Who, signal: AbortSignal): Response {
  let connection: LiveConnection | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      connection = new LiveConnection(parts, device, controller);
      signal.addEventListener("abort", () => connection?.close(), { once: true });
      try {
        connection.open();
      } catch (err) {
        connection.close();
        throw err;
      }
      if (signal.aborted) connection.close();
    },
    cancel: () => connection?.close(),
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" },
  });
}

class LiveConnection {
  private readonly encoder = new TextEncoder();
  private readonly ending = new AbortController();
  private readonly undo: Array<() => void> = [];
  /** What the page was last told about each watched message. */
  private told: ReadonlyMap<string, string> = new Map();
  /** And about what stands beside them. */
  private readonly toldBeside = new Map<string, string>();
  private readonly conversation: Conversation;
  private readonly tasks: TaskFeed;

  constructor(
    private readonly parts: LiveParts,
    private readonly who: Who,
    private readonly out: ReadableStreamDefaultController<Uint8Array>,
  ) {
    this.conversation = conversationOf(parts.deps, who.sessionKey);
    this.tasks = new TaskFeed(parts, who.sessionKey, (event) => this.send(event));
  }

  open(): void {
    this.undo.push(this.parts.pages.enter(this.who.sessionKey));
    const page = this.parts.timeline.page(this.conversation, undefined, WATCHED);
    this.told = new Map(page.messages.map((m) => [m.id, JSON.stringify(m)]));
    this.send({ type: "page", page });
    this.tellBeside();
    this.undo.push(this.parts.clock.onChange(() => this.tellMessages()));
    this.every(CHECK_EVERY_MS, () => this.checkAccess());
    this.every(HEARTBEAT_MS, () => this.write(": still here\n\n"));
    this.every(BESIDE_EVERY_MS, () => this.tellBeside());
    this.followTurns().catch((err: Error) => {
      couldNot("follow a page's turns", err);
      this.close();
    });
  }

  close(): void {
    if (this.ending.signal.aborted) return;
    this.ending.abort();
    for (const undo of this.undo) undo();
    try {
      this.out.close();
    } catch {
      // The browser closed it first.
    }
  }

  private every(ms: number, act: () => void): void {
    const timer = setInterval(() => safely("keep a page up to date", act), ms);
    this.undo.push(() => clearInterval(timer));
  }

  private send(event: ServerEvent): void {
    this.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  private write(chunk: string): void {
    if (this.ending.signal.aborted) return;
    if ((this.out.desiredSize ?? 0) < -BACKLOG) {
      this.close();
      return;
    }
    try {
      this.out.enqueue(this.encoder.encode(chunk));
    } catch {
      this.close();
    }
  }

  /** Signed out elsewhere, or off the allowlist: it ends here too. */
  private checkAccess(): void {
    const { deps } = this.parts;
    const { id, sessionKey } = this.who;
    if (deps.access.isSignedIn(id) && stillAdmitted(deps, sessionKey)) return;
    this.send({ type: "signed-out" });
    this.close();
  }

  private tellMessages(): void {
    const { messages: now, written: next } = this.parts.pages.latest(this.conversation);
    const changed = now.filter((m) => this.told.get(m.id) !== next.get(m.id));
    const gone = this.unsent(now, next);
    this.told = next;
    if (changed.length > 0 || gone.length > 0) {
      this.send({ type: "messages", messages: changed, gone });
    }
    if (this.tasks.tellNew()) this.tellTasks();
  }

  private tellTasks(): void {
    const { sessionKey } = this.who;
    this.tellIfNew({ type: "tasks", tasks: tasksOf(this.parts.tasks, sessionKey) });
  }

  /** Messages that vanished from inside the watched stretch, not off its far end. */
  private unsent(now: ChatMessage[], next: ReadonlyMap<string, string>): string[] {
    const oldest = now[0]?.atMs ?? 0;
    return [...this.told]
      .filter(([id, text]) => !next.has(id) && (JSON.parse(text) as ChatMessage).atMs > oldest)
      .map(([id]) => id);
  }

  private tellBeside(): void {
    const { sessionKey } = this.who;
    this.tellTasks();
    this.tellIfNew({ type: "work", work: this.parts.work.list(sessionKey) });
    this.tellIfNew({ type: "doing", doing: this.parts.work.doing(sessionKey) });
    this.tellIfNew({ type: "topics", topics: topicsOf(this.parts.deps, sessionKey) });
    this.tellIfNew({ type: "closed", closed: this.parts.closed.of(sessionKey) });
  }

  private tellIfNew(event: ServerEvent): void {
    const text = JSON.stringify(event);
    if (this.toldBeside.get(event.type) === text) return;
    this.toldBeside.set(event.type, text);
    this.send(event);
  }

  /** Pass on the daemon's events, and find it again when it restarts. */
  private async followTurns(): Promise<void> {
    const { signal } = this.ending;
    let up: boolean | null = null;
    const link = (now: boolean) => {
      if (up !== now) this.send({ type: "link", up: now });
      up = now;
    };
    while (!signal.aborted) {
      const events = await this.parts.deps.door.live(this.who.sessionKey, signal);
      if (signal.aborted) return;
      link(events !== null);
      if (events) {
        try {
          for await (const event of eventsIn(events)) this.pass(event);
        } catch {
          // It went away mid-line; what follows finds out whether it is back.
        }
        this.send({ type: "turn", turn: null });
        this.tasks.allOver();
      }
      await Bun.sleep(RECONNECT_MS);
    }
  }

  private pass(event: LiveEvent): void {
    // A reply leaves the running turn when it becomes a message. The message
    // goes first, so the words are never missing from the page in between.
    const settled =
      event.type === "turn" ? event.turn === null : event.from === 0 && event.text === "";
    if (settled) this.tellMessages();
    this.tasks.note(event);
    this.send(event);
  }
}

/** Newline-separated JSON as events; the blank lines are heartbeats. */
async function* eventsIn(stream: ReadableStream<Uint8Array>): AsyncGenerator<LiveEvent> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) if (line) yield JSON.parse(line) as LiveEvent;
  }
}
