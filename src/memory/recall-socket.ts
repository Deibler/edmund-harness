/**
 * The local socket a conversation's `semantic_search` asks the recall process
 * through, both ends of it. Each tool server used to load the whole index for
 * itself, 1.9 GB of a 16 GB Mac for ten minutes at a time: 10 of them on
 * 2026-12-23.
 */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SearchHit, SearchOptions } from "./vector-store.ts";

/** One search by a conversation's own tool, as JSON. */
export type ToolSearch = Pick<
  SearchOptions,
  "scope" | "sinceMs" | "untilMs" | "limit" | "minScore"
> & { text: string };
export type ToolSearchAnswer = { hits: SearchHit[]; rows: number } | { error: string };

export function recallSocketPath(dataDir: string): string {
  return resolve(dataDir, "run", "recall.sock");
}

/** How long a tool waits. The index may still be loading. */
const TOOL_SEARCH_MS = 30_000;

/**
 * Ask the recall process to search. Null when none is running, which is the
 * one case where a caller has to search for itself; one that is there and
 * fails is an error, because loading a second copy of the index beside it is
 * what this exists to end.
 */
export async function askRecallProcess(
  dataDir: string,
  search: ToolSearch,
  timeoutMs = TOOL_SEARCH_MS,
): Promise<ToolSearchAnswer | null> {
  try {
    const response = await fetch("http://recall.local/search", {
      unix: recallSocketPath(dataDir),
      method: "POST",
      body: JSON.stringify(search),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await response.json()) as ToolSearchAnswer;
  } catch (error) {
    const { name, code, message } = error as Error & { code?: string };
    if (code === "ENOENT" || code === "ECONNREFUSED") return null;
    return { error: name === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : message };
  }
}

/** Answer searches at `path` until the process ends or the server is stopped. */
export function serveToolSearches(
  path: string,
  search: (ask: ToolSearch) => Promise<ToolSearchAnswer>,
): { stop(): Promise<void> } {
  mkdirSync(dirname(path), { recursive: true });
  // A process that was killed leaves its socket behind, and nothing can bind
  // over one.
  rmSync(path, { force: true });
  const answer = async (request: Request): Promise<ToolSearchAnswer> => {
    try {
      return await search((await request.json()) as ToolSearch);
    } catch (error) {
      return { error: (error as Error).message };
    }
  };
  const server = Bun.serve({
    unix: path,
    fetch: async (request: Request) => Response.json(await answer(request)),
    // Longer than an asker waits. Without it a search that waits for the
    // index to load is cut off at 10 s. Bun takes it with `unix` and its types
    // do not say so (1.4.5; `server.timeout` has no effect there).
    idleTimeout: 60,
  } as unknown as Parameters<typeof Bun.serve>[0]);
  chmodSync(path, 0o600);
  return { stop: () => server.stop(true) };
}
