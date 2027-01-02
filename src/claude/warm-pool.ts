/**
 * The pool of warm Claude workers, one for the process, and what the rest of
 * the daemon may ask of it: show a running turn a message, let a worker go,
 * compact a conversation. Running a turn on it is runner.ts.
 */
import { injectIntoCodexTurn } from "../codex/mid-turn.ts";
import type { Config } from "../config/config.ts";
import type { SessionKey } from "../sessions/key.ts";
import { outlivingTurn } from "../util/log-context.ts";
import { log } from "../util/log.ts";
import type { InjectResult } from "./mid-turn.ts";
import { WorkerPool } from "./pool.ts";
import type { WorkerResult } from "./worker.ts";

/**
 * Process-wide WorkerPool singleton. Constructed once on first use when
 * `config.claude.pool.enabled` is true; null otherwise. `getPool` is the
 * gateway — if it returns null, the runner falls back to spawn-per-turn.
 */
let workerPool: WorkerPool | null = null;
export function getPool(config: Config): WorkerPool | null {
  if (!config.claude.pool.enabled) return null;
  if (!workerPool) {
    // Made in the first turn that needs it, and its timers run until the end.
    workerPool = outlivingTurn(
      null,
      () =>
        new WorkerPool({
          maxWorkers: config.claude.pool.max_workers,
          idleEvictMs: config.claude.pool.idle_evict_ms,
          perTurnIdleMs: config.claude.timeout_seconds * 1000,
        }),
    );
    log.info("claude", "worker pool initialized", {
      max: config.claude.pool.max_workers,
      idleEvictMs: config.claude.pool.idle_evict_ms,
    });
  }
  return workerPool;
}

/** Test/shutdown helper: drain the pool and clear the singleton. */
export async function shutdownWorkerPool(): Promise<void> {
  if (!workerPool) return;
  await workerPool.stop();
  workerPool = null;
}

/** Show a message to the session's running turn (see mid-turn.ts), on
 *  whichever CLI is running it: a Codex turn takes it at its next hook call
 *  (src/codex/mid-turn.ts), a pool worker through its input. Any other turn
 *  keeps it parked for its end. */
export function injectIntoRunningTurn(sessionKey: SessionKey, text: string): InjectResult {
  return (
    injectIntoCodexTurn(sessionKey, text) ??
    workerPool?.inject(sessionKey, text) ?? { ok: false, reason: "no worker pool" }
  );
}

/** Show a message to the session's running turn and resolve true only once
 *  it joined that turn (see WorkerPool.injectAndConfirm). */
export function injectIntoRunningTurnAndConfirm(
  sessionKey: SessionKey,
  text: string,
): Promise<boolean> {
  let settle: (joined: boolean) => void = () => {};
  const joined = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  // A Codex turn open for the session is the one running: its answer stands.
  if (injectIntoCodexTurn(sessionKey, text, settle)) return joined;
  return workerPool?.injectAndConfirm(sessionKey, text) ?? Promise.resolve(false);
}

/** Probe: is a worker currently bound to this session? Used by compaction
 *  to defer JSONL rewrites while a live worker has the file open. */
export function hasResidentWorker(sessionKey: SessionKey): boolean {
  return workerPool?.hasWorker(sessionKey) ?? false;
}

/** Is there a worker that holds this conversation? One started ahead of a turn
 *  is resident and has had none. */
export function isConversationWarm(sessionKey: SessionKey): boolean {
  return workerPool?.currentRebindKey(sessionKey) != null;
}

/** Evict this session's warm worker (if any). Used by healers that
 *  rewrite the persisted session JSONL — the resident process holds the
 *  broken transcript in memory, so without an eviction the repair never
 *  takes effect for exactly the session that errored. */
export async function evictWarmWorker(sessionKey: SessionKey, reason: string): Promise<boolean> {
  if (!workerPool?.hasWorker(sessionKey)) return false;
  await workerPool.evict(sessionKey, reason);
  return true;
}

/** Read-only snapshot of pool internals. null if the pool has never been
 *  initialized (pool disabled or no turns yet). */
export function getWorkerPoolStats() {
  return workerPool?.getStats() ?? null;
}

/** True while any pooled worker is mid-turn. Background maintenance (e.g.
 *  the RadarOmega freshness restart) uses this to defer until quiet. */
export function isWorkerPoolBusy(): boolean {
  return workerPool?.anyBusy() ?? false;
}

/**
 * Memory relief: evict the least recently used idle worker that has not
 * been used for ten minutes, so the conversation in progress keeps its warm
 * worker. Returns the evicted session, or null when none qualifies.
 */
export async function evictIdleWorkerForMemory(): Promise<string | null> {
  return workerPool?.evictLruIdle("memory pressure (lru)", 10 * 60_000) ?? null;
}

/** Force-evict every resident worker. Returns count evicted. The dashboard's
 *  "Flush pool" button; the memory governor evicts one at a time instead. */
export async function flushWorkerPool(): Promise<number> {
  if (!workerPool) return 0;
  return workerPool.flushAll("dashboard flush");
}

/** Inject Claude Code's `/compact` slash command into this session's warm
 *  worker, compacting the persistent JSONL in place. Returns null when there's
 *  no warm worker (cold sessions self-compact on first resume; nothing for us
 *  to do externally). See `WorkerPool.compactIfWarm` for the lock semantics. */
export async function compactWarmSession(
  sessionKey: SessionKey,
  signal?: AbortSignal,
): Promise<WorkerResult | null> {
  if (!workerPool) return null;
  return workerPool.compactIfWarm(sessionKey, signal);
}
