import type { BatchHandler } from "../channels/pipeline.ts";
import type { InboundMessage } from "../imessage/types.ts";
import { chatIdFromKey, conversationKey, taskKey, taskOf } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { type SubmitRequest, type SubmitResult, openDoor } from "./door.ts";
import { isOwnFile } from "./files.ts";
import { LiveHub } from "./hub.ts";
import { PastTurns } from "./past-turns.ts";
import type { AskPlain } from "./plain/words.ts";
import { WEB_SERVICE, type WebTurn, repliesOnWebsite, webRowId, webTurnOf } from "./session.ts";
import { type QueuedWebMessage, WebChatStore } from "./store.ts";
import { nameTask } from "./task-name.ts";
import { openTasksLine, taskNews, taskWakeNote } from "./task-notes.ts";
import { TaskStore, firstWords, isTaskId } from "./tasks.ts";
import type { About, LivePhase } from "./wire.ts";

/**
 * The website as a way into a conversation.
 *
 * A message typed there is handed to the person's own session exactly as a
 * text would be (`deliver`), so a second message sent while Edmund works, a
 * "stop", and the folding of several messages into one turn all behave the
 * same. The reply to a turn made only of website messages is kept in the
 * store, where the site finds it. When a text is in the turn too, the reply is
 * a text: the site shows the Messages thread as well, so nothing is missed on
 * either side.
 *
 * A task (`tasks.ts`) is a session of its own under the person's key, and goes
 * the same way: its messages, its turns and what wakes it are told apart only
 * by the key.
 */

/** Tasks he can be at work in at once, for one person and for everyone: each is a process of its own. */
const TASKS_AT_ONCE = 4;
const TASKS_ON_THIS_MAC = 8;
const NEWS_MESSAGES = 200;
const TASKS_READ = 60;

/** A message left unanswered by a stop is picked up again within this long. */
const REPLAY_WITHIN_MS = 6 * 3_600_000;

export type WebChannelOptions = {
  dataDir: string;
  maxMessageChars: number;
  /** Whether this conversation may be used from the website. */
  admits: (sessionKey: string) => boolean;
  /** The chat guid the conversation's session already uses. */
  chatGuidFor: (sessionKey: string) => string | undefined;
  /** Hand a message to its session, as the Messages watcher does. */
  deliver: (sessionKey: string, msg: InboundMessage) => void;
  /** Stop the turn running in a conversation. */
  interrupt: (sessionKey: string) => boolean;
  presentable: (sessionKey: string, text: string, unchecked: string) => string | null;
  /** Why a message cannot be taken on the website, for the few that belong in Messages. */
  notHere?: (sessionKey: string, text: string) => string | null;
  /** Someone has the conversation open in a browser. What it returns is called when they leave. */
  opened?: (sessionKey: string) => (() => void) | undefined;
  /** Asks the small model for a task's name; without it a task keeps its first words. */
  askPlain?: AskPlain | null;
  /** Tell the person, in Messages, that a browser signed in. */
  announceDevice?: (sessionKey: string, chatGuid: string, label: string) => void;
};

/** What a running turn tells the website. */
export type WebTurnWatcher = Pick<
  WebChannel,
  "activity" | "text" | "clear" | "joined" | "seen" | "failed" | "newsOfTasks"
>;

type Running = { turn: WebTurn | undefined; chatGuid: string };

export class WebChannel implements WebTurnWatcher {
  readonly store: WebChatStore;
  private readonly tasks: TaskStore;
  private readonly hub: LiveHub;
  private readonly door: { port: number; close: () => void };
  /** The website messages each running turn holds. */
  private readonly turns = new Map<string, Running>();
  /**
   * The website messages no turn has finished with, by the thread each is in.
   * A task is one he is at work in from the moment its message is taken, not
   * from when its turn starts. Kept here and not in the store: a restart hands
   * over again what it finds waiting, and nothing else is held.
   */
  private readonly unanswered = new Map<string, string>();
  private turnCount = 0;
  /** When each conversation last had a text from the person. */
  private readonly lastTextMs = new Map<string, number>();

  constructor(private readonly opts: WebChannelOptions) {
    this.store = new WebChatStore(opts.dataDir);
    this.store.closeAllTurns();
    this.tasks = new TaskStore(this.store.db);
    const past = new PastTurns(this.store.db);
    this.hub = new LiveHub({
      presentable: opts.presentable,
      ended: (key, turn) => {
        if (turn.steps.length > 0 && opts.admits(key)) past.add(key, turn);
      },
    });
    this.door = openDoor(opts.dataDir, {
      submit: (req) => this.submit(req),
      stop: (sessionKey, task) => opts.interrupt(task ? taskKey(sessionKey, task) : sessionKey),
      follow: (sessionKey, listener) => {
        const left = opts.opened?.(sessionKey);
        const unfollow = this.hub.follow(sessionKey, listener);
        return () => {
          unfollow();
          left?.();
        };
      },
      signedIn: (sessionKey, label) => {
        opts.announceDevice?.(sessionKey, this.chatGuid(sessionKey), label);
      },
    });
  }

  private chatGuid(sessionKey: string): string {
    return (
      this.opts.chatGuidFor(conversationKey(sessionKey)) || `any;-;${chatIdFromKey(sessionKey)}`
    );
  }

  // --- in ---

  submit(req: SubmitRequest): SubmitResult {
    if (!this.opts.admits(req.sessionKey)) {
      return { ok: false, status: 403, error: "This conversation is not open on the website." };
    }
    const text = req.text.trim();
    if (!text && req.files.length === 0) {
      return { ok: false, status: 400, error: "There is nothing to send." };
    }
    if (text.length > this.opts.maxMessageChars) {
      return {
        ok: false,
        status: 413,
        error: `That is longer than ${this.opts.maxMessageChars.toLocaleString("en-US")} characters. Send it as a file.`,
      };
    }
    const elsewhere = this.opts.notHere?.(req.sessionKey, text);
    if (elsewhere) return { ok: false, status: 409, error: elsewhere };
    if (!req.files.every((f) => isOwnFile(this.opts.dataDir, req.sessionKey, f.path))) {
      return { ok: false, status: 400, error: "That file is not part of this conversation." };
    }
    const atMs = Date.now();
    const thread = req.task ? taskKey(req.sessionKey, req.task) : req.sessionKey;
    if (req.task) {
      const refused = this.enterTask(req.sessionKey, req.task, text || req.files[0]!.name, atMs);
      if (refused) return refused;
    }
    const rowId = webRowId(atMs);
    const chatGuid = this.chatGuid(req.sessionKey);
    const { message, fresh } = this.store.receive({
      sessionKey: thread,
      chatGuid,
      fromHandle: chatIdFromKey(req.sessionKey),
      body: text,
      files: req.files,
      clientId: req.clientId,
      rowId,
      atMs,
      about: req.about,
    });
    if (fresh) {
      try {
        this.hand({ ...message, chatGuid, rowId });
      } catch (err) {
        this.answered([message.guid]);
        throw err;
      }
    }
    return { ok: true, id: message.guid };
  }

  /** A message is on its way into a task, which begins with it. Why it may not, or null. */
  private enterTask(sessionKey: string, id: string, words: string, atMs: number) {
    const atWork = this.tasksAtWork();
    if (!atWork.has(taskKey(sessionKey, id))) {
      const theirs = [...atWork].filter((key) => conversationKey(key) === sessionKey);
      const error =
        theirs.length >= TASKS_AT_ONCE
          ? `Edmund is already working in ${TASKS_AT_ONCE} of your tasks. Send this when one of them is done.`
          : atWork.size >= TASKS_ON_THIS_MAC
            ? "Edmund is working in as many tasks as he can at once. Send this again in a few minutes."
            : null;
      if (error) return { ok: false, status: 429, error } as const;
    }
    return isTaskId(id) && this.tasks.write(sessionKey, id, firstWords(words), atMs)
      ? null
      : ({ ok: false, status: 404, error: "That task is not here." } as const);
  }

  /** The threads of every task with a turn running or a message waiting for one. */
  private tasksAtWork(): Set<string> {
    const threads = [...this.hub.running(), ...this.unanswered.values()];
    return new Set(threads.filter((key) => taskOf(key) !== null));
  }

  private taskTitle(sessionKey: string): string | null {
    const id = taskOf(sessionKey);
    return id && (this.tasks.title(conversationKey(sessionKey), id) ?? "New task");
  }

  private hand(m: QueuedWebMessage): void {
    const task = taskOf(m.sessionKey);
    const title = this.taskTitle(m.sessionKey);
    this.unanswered.set(m.guid, m.sessionKey);
    this.opts.deliver(m.sessionKey, {
      rowId: m.rowId,
      msgGuid: m.guid,
      chatIdentifier: m.fromHandle,
      chatGuid: m.chatGuid,
      isGroup: false,
      fromHandle: m.fromHandle,
      fromMe: false,
      text: m.body,
      timestampMs: m.atMs,
      attachments: m.files.map((f) => f.path),
      attachmentTranscripts: {},
      service: WEB_SERVICE,
      about: task && title ? { kind: "task", id: task, title } : m.about,
      replyToGuid: null,
    });
  }

  /** Run what the last stop left unanswered. */
  replayQueued(): void {
    const left = this.store.queued(Date.now() - REPLAY_WITHIN_MS);
    // Someone may have been taken off the site since they wrote.
    const admitted = (m: QueuedWebMessage) => this.opts.admits(conversationKey(m.sessionKey));
    this.store.settle(left.filter((m) => !admitted(m)).map((m) => m.guid));
    const waiting = left.filter(admitted);
    if (waiting.length === 0) return;
    log.info("webchat", "answering messages a stop left waiting", { count: waiting.length });
    for (const m of waiting) this.hand(m);
  }

  // --- a turn ---

  /** Follow every turn of every conversation: the site shows them all. */
  track(handler: BatchHandler): BatchHandler {
    return async (sessionKey, batch) => {
      const turn = webTurnOf(batch);
      const chatGuid = batch[0]?.chatGuid ?? "";
      this.turns.set(sessionKey, { turn, chatGuid });
      this.begin(sessionKey, chatGuid, repliesOnWebsite(turn), this.aboutOf(turn));
      try {
        await handler(sessionKey, batch);
        this.seen(this.turns.get(sessionKey)?.turn?.msgGuids ?? []);
      } finally {
        // However it went, nothing more comes of these.
        this.answered(this.turns.get(sessionKey)?.turn?.msgGuids ?? []);
        this.turns.delete(sessionKey);
        this.finish(sessionKey);
      }
    };
  }

  /**
   * A turn nobody's message started: a finished agent, a reminder. `answers`
   * says it finishes something the person asked for, and then it is told where
   * they are: on the website if they last wrote there and still have it open.
   * In a task it is told in the task, and `note` says whether anyone is there.
   */
  wakeUp(
    sessionKey: string,
    answers: boolean,
  ): { here: boolean; note: string | null; end: () => void } {
    const title = this.taskTitle(sessionKey);
    const here = title !== null || (answers && this.isWhereTheyAre(sessionKey));
    this.begin(sessionKey, this.chatGuid(sessionKey), here, null, true);
    return {
      here,
      note: title && taskWakeNote(title, this.hub.isOpen(sessionKey)),
      end: () => this.finish(sessionKey),
    };
  }

  /**
   * What the conversation is told of its tasks at the start of a turn: what
   * happened in them since it was last told, and what is open when the turn
   * begins with nothing before it. A task is told nothing: none is kept under
   * a task's own key.
   */
  newsOfTasks(sessionKey: string, newThread: boolean): string | null {
    const news = taskNews(this.tasks.takeUntold(sessionKey), (id, afterId) =>
      this.store.after(taskKey(sessionKey, id), afterId, NEWS_MESSAGES),
    );
    const open = newThread ? openTasksLine(this.tasks.list(sessionKey, TASKS_READ)) : null;
    return [news, open].filter(Boolean).join("\n") || null;
  }

  /** What every message of a turn is about, when it is the same for all of them. */
  private aboutOf(turn: WebTurn | undefined): About | null {
    const [first, ...rest] = (turn?.msgGuids ?? []).map((g) => this.store.find(g)?.about ?? null);
    return first && rest.every((a) => a?.id === first.id) ? first : null;
  }

  private begin(
    sessionKey: string,
    chatGuid: string,
    here: boolean,
    about: About | null,
    stepsOnly = false,
  ): void {
    if (here) this.store.openTurn(sessionKey, chatGuid, about);
    this.hub.start(
      sessionKey,
      `t${Date.now().toString(36)}-${++this.turnCount}`,
      here ? "website" : "messages",
      stepsOnly,
    );
  }

  private finish(sessionKey: string): void {
    this.store.closeTurn(sessionKey);
    this.hub.end(sessionKey);
    void this.nameIfNew(sessionKey);
  }

  /** A task that has been answered once gets a name. */
  private async nameIfNew(sessionKey: string): Promise<void> {
    const id = taskOf(sessionKey);
    const { askPlain } = this.opts;
    const conversation = conversationKey(sessionKey);
    if (!id || !askPlain || !this.tasks.isUnnamed(conversation, id)) return;
    try {
      const messages = this.store.after(sessionKey, 0, NEWS_MESSAGES);
      const name = await nameTask(askPlain, conversation, messages);
      if (name) this.tasks.name(conversation, id, name);
    } catch (err) {
      log.warn("webchat", "a task was not named", { err: (err as Error).message });
    }
  }

  /** The turn now answers `turn`: messages joined it, or were put back. */
  joined(sessionKey: string, turn: WebTurn | undefined): void {
    const running = this.turns.get(sessionKey);
    if (!running) return;
    running.turn = turn;
    const here = repliesOnWebsite(turn);
    if (here) this.store.openTurn(sessionKey, running.chatGuid, this.aboutOf(turn));
    else this.store.closeTurn(sessionKey);
    this.hub.redirect(sessionKey, here ? "website" : "messages");
  }

  /** Messages the model has dealt with: a restart does not bring them back. */
  seen(msgGuids: readonly string[]): void {
    this.store.settle(msgGuids);
    this.answered(msgGuids);
  }

  private answered(msgGuids: readonly string[]): void {
    for (const guid of msgGuids) this.unanswered.delete(guid);
  }

  /** The turn ended without an answer. */
  failed(sessionKey: string): void {
    this.hub.failed(sessionKey);
  }

  /** Whether the turn running in a conversation is answering on the website. */
  isAnswering(sessionKey: string): boolean {
    return this.store.openTurnFor(sessionKey) !== null;
  }

  activity(sessionKey: string, phase: LivePhase, detail?: string): void {
    this.hub.activity(sessionKey, phase, detail);
  }

  text(sessionKey: string, delta: string): void {
    this.hub.text(sessionKey, delta);
  }

  /** What was being written was sent, or is being written again. */
  clear(sessionKey: string): void {
    this.hub.clear(sessionKey);
  }

  // --- out ---

  /** Put a reply on the website. */
  reply(sessionKey: string, text: string): void {
    this.store.say({ sessionKey, chatGuid: this.chatGuid(sessionKey), body: text });
    this.hub.clear(sessionKey);
  }

  /** Note a text, so a conversation that moved back to Messages is answered there. */
  textArrived(sessionKey: string, atMs: number): void {
    this.lastTextMs.set(sessionKey, atMs);
  }

  private isWhereTheyAre(sessionKey: string): boolean {
    const wroteHere = this.store.lastFromPersonMs(sessionKey);
    return (
      wroteHere > 0 &&
      wroteHere > (this.lastTextMs.get(sessionKey) ?? 0) &&
      this.hub.isOpen(sessionKey)
    );
  }

  /** Stop answering the site. The store stays open for a turn still ending. */
  close(): void {
    this.door.close();
  }
}
