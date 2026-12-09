/**
 * Which conversation each grok_ask thread belongs to.
 *
 * A thread is the Grok CLI's own id for a conversation, and carrying one on
 * puts everything said in it in front of Grok. A chat may carry on only the
 * threads it started, so what one chat told Grok never reaches another.
 *
 * Kept as one small JSON file in the data dir, written whole through a
 * rename. Threads unused for THREAD_TTL_MS are forgotten.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type ThreadRecord = { sessionKey: string; createdAt: number; usedAt: number };
type ThreadFile = Record<string, ThreadRecord>;

/** A thread nobody has used in this long is forgotten. */
export const THREAD_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function threadsPath(dataDir: string): string {
  return join(dataDir, "grok-cli", "threads.json");
}

function load(path: string): ThreadFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as ThreadFile) : {};
  } catch {
    return {};
  }
}

function save(path: string, threads: ThreadFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(threads));
  renameSync(tmp, path);
}

/** True when `thread` was started by `sessionKey` and is still remembered. */
export function ownsThread(
  dataDir: string,
  sessionKey: string,
  thread: string,
  nowMs = Date.now(),
): boolean {
  const record = load(threadsPath(dataDir))[thread];
  return !!record && record.sessionKey === sessionKey && nowMs - record.usedAt < THREAD_TTL_MS;
}

/** Record that `sessionKey` used `thread` (starting it, or carrying it on). */
export function rememberThread(
  dataDir: string,
  sessionKey: string,
  thread: string,
  nowMs = Date.now(),
): void {
  const path = threadsPath(dataDir);
  const threads = load(path);
  for (const [id, record] of Object.entries(threads)) {
    if (nowMs - record.usedAt >= THREAD_TTL_MS) delete threads[id];
  }
  const existing = threads[thread];
  if (existing && existing.sessionKey !== sessionKey) return;
  threads[thread] = { sessionKey, createdAt: existing?.createdAt ?? nowMs, usedAt: nowMs };
  save(path, threads);
}
