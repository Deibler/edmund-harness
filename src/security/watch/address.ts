/**
 * Where the watch listens, and the settings that make a worker report to it.
 *
 * Claude Code can call an HTTP endpoint before and after every tool call
 * (measured on CLI 2.1.332, 2026-11-25): the request carries the tool's name
 * and arguments, and an answer of "deny" stops the call before it runs. No
 * process is started per call, which is what makes watching every call
 * affordable. When nothing answers, the call goes ahead and the CLI says so
 * in its event stream (`hook_no_verdict`), so a watch that has gone quiet is
 * itself visible.
 *
 * The daemon writes down where it listens at every start; whatever starts a
 * worker reads it here. A worker started while no watch is running gets no
 * hook and behaves as it always did.
 *
 * A worker's hooks are fixed when it starts, and a sub-agent outlives a
 * restart of the daemon. So the watch answers where the last one did, with
 * the same key, whenever it can have that port again. It used to take a new
 * port and mint a new key at every start, and a sub-agent that rode through
 * a restart then called an address nothing answered on: every tool call it
 * made from there to its end ran unwatched.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../../util/atomic-write.ts";

export type WatchAddress = { port: number; key: string };

const addressFile = (dataDir: string) => join(dataDir, "run", "watch.json");

function write(dataDir: string, record: WatchAddress & { down?: true }): void {
  atomicWriteFileSync(addressFile(dataDir), `${JSON.stringify(record)}\n`);
  try {
    chmodSync(addressFile(dataDir), 0o600);
  } catch {}
}

function read(dataDir: string): (WatchAddress & { down?: unknown }) | null {
  try {
    const raw = JSON.parse(readFileSync(addressFile(dataDir), "utf8")) as Partial<WatchAddress> & {
      down?: unknown;
    };
    if (typeof raw.port !== "number" || typeof raw.key !== "string" || !raw.key) return null;
    return { port: raw.port, key: raw.key, down: raw.down };
  } catch {
    return null;
  }
}

/**
 * The watch says where it is. On the port the last watch had, it keeps that
 * watch's key, so a worker started under the last one is still let in. On
 * any other port it mints a new one: whoever holds the old port now has been
 * shown the old key by every worker still calling it.
 */
export function announceWatch(dataDir: string, port: number): WatchAddress {
  const last = lastWatchAddress(dataDir);
  const key = last && last.port === port ? last.key : randomBytes(24).toString("hex");
  const address = { port, key };
  write(dataDir, address);
  return address;
}

/**
 * Take the address down, so that nothing started after this waits on a watch
 * that is gone. The address itself is kept, marked down, for the next watch
 * to answer on.
 */
export function withdrawWatch(dataDir: string): void {
  const last = lastWatchAddress(dataDir);
  if (last) write(dataDir, { ...last, down: true });
}

/** Where the watch is now; null when none is running or none has run. */
export function readWatchAddress(dataDir: string): WatchAddress | null {
  const record = read(dataDir);
  return record && !record.down ? { port: record.port, key: record.key } : null;
}

/** Where the last watch answered, running or not: where the next one should. */
export function lastWatchAddress(dataDir: string): WatchAddress | null {
  const record = read(dataDir);
  return record ? { port: record.port, key: record.key } : null;
}

/**
 * Listen where the last watch did, or on any free port when that one cannot
 * be had. `listen` throws when its port is taken.
 */
export function listenWhereLast<T>(last: WatchAddress | null, listen: (port: number) => T): T {
  if (last) {
    try {
      return listen(last.port);
    } catch {
      // Something else has it. Workers still calling it cannot be reached
      // either way; a free port serves everything started from here on.
    }
  }
  return listen(0);
}

/**
 * How long a call may wait on the watch, in seconds. Longer than the watch
 * ever takes to answer a held call (the judge's own limit is shorter), so
 * that the watch decides what happens to a slow verdict and the CLI's own
 * timeout only catches a watch that has stopped answering.
 */
const HOOK_TIMEOUT_SECONDS = { before: 20, after: 5 } as const;

/**
 * The settings fragment that sends every tool call of one session's worker
 * to the watch: before it runs, where it can be refused, and after, with
 * what came back. Empty when there is no watch to report to.
 */
export function watchHookSettings(
  address: WatchAddress | null,
  sessionKey: string,
): Record<string, unknown> {
  if (!address) return {};
  const base = `http://127.0.0.1:${address.port}`;
  const session = encodeURIComponent(sessionKey);
  const hook = (path: string, timeout: number) => ({
    matcher: "*",
    hooks: [
      {
        type: "http",
        url: `${base}/${path}/${session}`,
        timeout,
        headers: { Authorization: `Bearer ${address.key}` },
      },
    ],
  });
  return {
    hooks: {
      PreToolUse: [hook("pre", HOOK_TIMEOUT_SECONDS.before)],
      PostToolUse: [hook("post", HOOK_TIMEOUT_SECONDS.after)],
    },
  };
}

/** Two settings fragments as one: their hooks side by side, everything else from the later. */
export function mergeSettings(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const hooksA = (a.hooks ?? {}) as Record<string, unknown[]>;
  const hooksB = (b.hooks ?? {}) as Record<string, unknown[]>;
  const hooks: Record<string, unknown[]> = {};
  for (const event of new Set([...Object.keys(hooksA), ...Object.keys(hooksB)])) {
    hooks[event] = [...(hooksA[event] ?? []), ...(hooksB[event] ?? [])];
  }
  return { ...a, ...b, ...(Object.keys(hooks).length > 0 ? { hooks } : {}) };
}
