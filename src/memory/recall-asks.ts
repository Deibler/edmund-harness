/**
 * What is said between the recall process (src/boot/recall-process.ts), which
 * holds the index, and the two that ask it: the daemon over its pipe
 * (recall-client.ts) and a conversation's tools over a local socket
 * (recall-socket.ts).
 */
import type { AutoRecallOptions, AutoRecallResult } from "./auto-recall.ts";
import type { Indexer } from "./indexer.ts";
import type { OutageEvent } from "./outage.ts";

/** Everything that can be sent: naming people is the asker's own work. */
export type RecallOptions = Omit<AutoRecallOptions, "speakerLabel" | "prepared">;
export type IndexTick = Awaited<ReturnType<Indexer["tick"]>>;

/** What the daemon asks for, by name, with its answer. */
export type RecallAsks = {
  recall: { ask: { text: string; opts: RecallOptions }; answer: AutoRecallResult };
  tick: { ask: Record<string, never>; answer: IndexTick };
};

export type RecallQuestion = {
  [K in keyof RecallAsks]: { id: number; what: K } & RecallAsks[K]["ask"];
}[keyof RecallAsks];

export type ToRecall =
  | RecallQuestion
  /** Have the embedding model loaded; let it go, because memory is short. */
  | { what: "warm" }
  | { what: "trim" }
  /** A message that will be asked about shortly (query-ahead.ts). */
  | { what: "prepare"; text: string };

export type FromRecall =
  | { ready: true }
  | { outage: OutageEvent }
  | { id: number; ok: true; answer: unknown }
  | { id: number; ok: false; error: string };
