import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../util/log.ts";

/**
 * What a conversation's own process was started with, so that a copy of it can
 * be started beside it (agents/copy.ts).
 *
 * Kept in the conversation's folder, for this user only: it holds the system
 * prompt, and what is in that folder goes when the person is erased. One file
 * a conversation. The process is told which one is its own, so a tool server
 * never takes another process's for its own.
 */
const FILE = ".worker.json";
const MINE = "EDMUND_WORKER";

/** Write it down, and return the environment to start the process with. */
export function noteWorker(
  argv: string[],
  env: Record<string, string>,
  cwd: string | undefined,
): Record<string, string> {
  // A run in a session of its own is not the conversation.
  if (!cwd || env.EDMUND_FRESH_RUN) return env;
  const id = randomUUID();
  try {
    const path = join(cwd, FILE);
    writeFileSync(path, JSON.stringify({ id, argv }), { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch (err) {
    log.warn("claude-worker", "could not note what it was started with", {
      err: (err as Error).message,
    });
    return env;
  }
  return { ...env, [MINE]: id };
}

/** The arguments the process this one belongs to was started with; null when
 *  it is not a conversation on Claude Code. */
export function ownWorkerArgs(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string[] | null {
  if (!env[MINE]) return null;
  try {
    const noted = JSON.parse(readFileSync(join(cwd, FILE), "utf8")) as {
      id: string;
      argv: string[];
    };
    return noted.id === env[MINE] ? noted.argv : null;
  } catch {
    return null;
  }
}
