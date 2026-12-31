/**
 * The daemon's end of recall. The index lives in a process of its own
 * (src/boot/recall-process.ts); this starts it, asks it, and starts it again
 * when it dies.
 *
 * Until 2026-12-24 the daemon held the index itself: 714,000 rows, 4.9
 * million objects, 1.7 GB, over a 4.6 GB file. A search held the daemon's one
 * thread for about a second a message. A pass of the indexer read the file on
 * it: a 3 s hold caught in the act was SQLite's `pread` for four fifths of its
 * length. And while the Mac was short of memory, part of the 1.7 GB was in
 * swap: so it was at 59 of the 75 longest stops of three days, against 27% of
 * the time in general. On 2026-12-23 the thread stopped for over five seconds
 * 54 times, the longest 46 s, with every conversation waiting.
 */
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { log } from "../util/log.ts";
import type { AutoRecallResult } from "./auto-recall.ts";
import { type OutageAfter, type OutageEvent, OutageWatch } from "./outage.ts";
import type { FromRecall, IndexTick, RecallAsks, RecallOptions, ToRecall } from "./recall-asks.ts";

export type RecallClientOptions = {
  script: URL;
  onOutage: (event: OutageEvent) => void;
  /** A reply is never held for recall longer than this. */
  recallMs?: number;
  /** One pass of the indexer; a backfill's is minutes. */
  tickMs?: number;
  /** The first wait before a dead process is started again; doubles, to a minute. */
  restartMs?: number;
  outageAfter?: OutageAfter;
};

type Waiting = {
  resolve: (answer: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const RESTART_MAX_MS = 60_000;
/** Recalls in a row without an answer before the process is taken to be stuck. */
const STUCK_AFTER = 3;

export class RecallClient {
  private child: Subprocess | null = null;
  private ready = false;
  private outbox: ToRecall[] = [];
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;
  private startedAtMs = 0;
  private readonly firstWaitMs: number;
  private restartWaitMs: number;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private unanswered = 0;
  private closed = false;
  private readonly outage: OutageWatch;

  constructor(private readonly opts: RecallClientOptions) {
    this.firstWaitMs = opts.restartMs ?? 1_000;
    this.restartWaitMs = this.firstWaitMs;
    this.outage = new OutageWatch("recall process", opts.onOutage, opts.outageAfter);
  }

  start(): void {
    if (this.child || this.closed) return;
    this.startedAtMs = Date.now();
    try {
      const child: Subprocess = Bun.spawn([process.execPath, fileURLToPath(this.opts.script)], {
        // stderr is where a crash of the runtime itself is written.
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env },
        serialization: "advanced",
        ipc: (message) => this.hear(child, message as FromRecall),
        // A tick later: for a process that is gone at once, Bun calls this
        // before `Bun.spawn` has returned and there is a `child` to compare.
        onExit: (_proc, code, signal) => {
          setImmediate(() => {
            if (this.child === child) this.gone(`exited (${signal ?? `code ${code}`})`);
          });
        },
      });
      this.child = child;
    } catch (error) {
      this.gone(`did not start: ${(error as Error).message}`);
    }
  }

  /** What this message brings back. Rejects when it could not be asked. */
  async recall(text: string, opts: RecallOptions): Promise<AutoRecallResult> {
    try {
      const answer = await this.ask("recall", { text, opts }, this.opts.recallMs ?? 10_000);
      this.unanswered = 0;
      this.outage.worked();
      return answer;
    } catch (error) {
      this.outage.failed((error as Error).message);
      throw error;
    }
  }

  /** One pass of the indexer. */
  tick(): Promise<IndexTick> {
    return this.ask("tick", {}, this.opts.tickMs ?? 30 * 60_000);
  }

  warm(): void {
    this.send({ what: "warm" });
  }

  /** Start on a message that is still being held. Nothing answers, and
   *  nothing is lost by a process that is not there to hear it. */
  prepare(text: string): void {
    if (this.ready && text) this.send({ what: "prepare", text });
  }

  trim(): void {
    // Nothing to let go in a process that has not started.
    if (this.ready) this.send({ what: "trim" });
  }

  close(): void {
    this.closed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    this.child = null;
    child?.kill();
    this.failAll("the daemon is stopping");
  }

  private ask<K extends keyof RecallAsks>(
    what: K,
    ask: RecallAsks[K]["ask"],
    timeoutMs: number,
  ): Promise<RecallAsks[K]["answer"]> {
    if (this.closed) return Promise.reject(new Error("recall is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`the recall process gave no answer in ${timeoutMs / 1000} s`));
        if (what === "recall" && ++this.unanswered >= STUCK_AFTER) {
          this.unanswered = 0;
          this.child?.kill("SIGKILL");
        }
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as Waiting["resolve"], reject, timer });
      this.send({ id, what, ...ask } as ToRecall);
    });
  }

  private send(message: ToRecall): void {
    if (this.ready && this.child) this.child.send(message);
    // Asked while it starts, or starts again: said once it is listening.
    else if (this.outbox.length < 100) this.outbox.push(message);
  }

  private hear(child: Subprocess, message: FromRecall): void {
    if (this.child !== child) return;
    if ("ready" in message) {
      this.ready = true;
      for (const held of this.outbox.splice(0)) child.send(held);
    } else if ("outage" in message) {
      this.opts.onOutage(message.outage);
    } else {
      const asked = this.waiting.get(message.id);
      if (!asked) return; // Answered after its time was up.
      this.waiting.delete(message.id);
      clearTimeout(asked.timer);
      if (message.ok) asked.resolve(message.answer);
      else asked.reject(new Error(message.error));
    }
  }

  private gone(how: string): void {
    this.child = null;
    this.ready = false;
    this.outbox = [];
    this.failAll(`the recall process ${how}`);
    // One that ran a while and died is a first failure, not the next of a run.
    if (Date.now() - this.startedAtMs > RESTART_MAX_MS) this.restartWaitMs = this.firstWaitMs;
    const waitMs = this.restartWaitMs;
    this.restartWaitMs = Math.min(waitMs * 2, RESTART_MAX_MS);
    log.warn("recall", `the recall process ${how}; starting it again`, { wait_ms: waitMs });
    this.restartTimer = setTimeout(() => this.start(), waitMs);
  }

  private failAll(why: string): void {
    for (const asked of this.waiting.values()) {
      clearTimeout(asked.timer);
      asked.reject(new Error(why));
    }
    this.waiting.clear();
  }
}
