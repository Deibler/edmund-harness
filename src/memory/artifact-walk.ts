/**
 * Finding the sandbox files the recall index should hold, in a process of
 * its own.
 *
 * The index learns of a new or changed file by looking: every tick it walks
 * every conversation's sandbox and reads each candidate file's time. That is
 * one `stat` for each of some 115,000 files, and it ran on the daemon's main
 * thread: 1.2-2.1 s a minute with nothing else running (measured 2026-11-12),
 * twice that every tenth minute when the same files were walked again only
 * to be counted, and 5-6 s after a start, when the disk had not been read
 * yet (2026-11-25 and 26). The loop monitor does not report a stop under five
 * seconds, so most of these never showed.
 *
 * The walk has nothing to do with the daemon's state: directories in, paths
 * and times out. So it runs in a child, once a tick, and the same pass gives
 * both the files to index and the count the coverage bar wants.
 */
import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPENDENCY_DIRS } from "../persona/sandbox.ts";
import { withoutProcessLog } from "../util/log-instrument.ts";

/** Files a machine rewrites on a clock: their text is state, not anything
 *  someone would recall. The kitchen drain rewrites each site's pending.json
 *  on every pass as its heartbeat, so indexing them re-embedded three files a
 *  minute, every minute (2026-09-24). Matched on the file name. */
export const MACHINE_STATE_FILES = new Set(["pending.json"]);

/** What is indexed from a sandbox when the config names no extensions. */
export const DEFAULT_ARTIFACT_EXTENSIONS = [
  ".md",
  ".markdown",
  ".txt",
  ".html",
  ".htm",
  ".json",
  ".yaml",
  ".yml",
  ".csv",
  ".tsv",
  ".ts",
  ".js",
  ".py",
];

type ArtifactCandidate = {
  path: string;
  mtime: number;
  sessionDir: string;
  chatGuid: string;
};

export type ArtifactWalkRequest = {
  /** One conversation's sandbox, and the chat its files belong to. */
  roots: Array<{ dir: string; chatGuid: string }>;
  exts: string[];
  /** Only files changed after this are candidates. */
  watermark: number;
  /** At most this many candidates come back: the oldest. */
  cap: number;
};

export type ArtifactWalkResult = {
  /** Every indexable file under the roots, whatever its time. */
  total: number;
  /** The `cap` oldest files changed after the watermark, oldest first. */
  candidates: ArtifactCandidate[];
};

function walkArtifacts(
  root: string,
  exts: Set<string>,
  watermark: number,
  visit: (path: string, mtime: number) => void,
): void {
  const SKIP_DIRS = new Set([
    ".resized",
    ".inline-images",
    "images",
    "videos",
    "voice-memos",
    "received-images",
    "received-videos",
    "received-audio",
    "received-files",
    "agents",
    "teams",
    ...DEPENDENCY_DIRS,
  ]);
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".") continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        stack.push(p);
        continue;
      }
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (MACHINE_STATE_FILES.has(lower)) continue;
      const dot = lower.lastIndexOf(".");
      if (dot < 0) continue;
      const ext = lower.slice(dot);
      if (!exts.has(ext)) continue;
      let mtime: number;
      try {
        mtime = statSync(p).mtimeMs;
      } catch {
        continue;
      }
      if (mtime <= watermark) continue;
      visit(p, mtime);
    }
  }
}

/**
 * Walk every root on the calling thread. What the child runs, and what the
 * indexer falls back to when a child cannot be started.
 *
 * OLDEST FIRST, capped. The order is what makes the cap safe: the indexer
 * moves its watermark only over the files it was handed, so everything
 * beyond the cap stays above it and is found again next tick.
 */
export function walkSandboxes(request: ArtifactWalkRequest): ArtifactWalkResult {
  const exts = new Set(request.exts.map((e) => e.toLowerCase()));
  let total = 0;
  const changed: ArtifactCandidate[] = [];
  for (const root of request.roots) {
    walkArtifacts(root.dir, exts, 0, (path, mtime) => {
      total++;
      if (mtime > request.watermark) {
        changed.push({ path, mtime, sessionDir: root.dir, chatGuid: root.chatGuid });
      }
    });
  }
  changed.sort((a, b) => a.mtime - b.mtime);
  return { total, candidates: changed.slice(0, request.cap) };
}

/** A walk has a disk to wait for, but not for this long. */
const WALK_TIMEOUT_MS = 120_000;

/**
 * The same walk in a child process. Rejects when the child cannot be started,
 * fails, says something that is not a result, or takes too long.
 */
export async function walkSandboxesInChild(
  request: ArtifactWalkRequest,
  script: URL = new URL("./artifact-walk-child.ts", import.meta.url),
  timeoutMs = WALK_TIMEOUT_MS,
): Promise<ArtifactWalkResult> {
  // One a minute for as long as the daemon runs: not a line each in the
  // record of child processes.
  const child = withoutProcessLog(() =>
    Bun.spawn([process.execPath, fileURLToPath(script)], {
      stdin: new Blob([JSON.stringify(request)]),
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) throw new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`);
    if (code !== 0) throw new Error(`exit ${code}: ${err.trim().slice(0, 300)}`);
    const result = JSON.parse(out) as ArtifactWalkResult;
    if (typeof result.total !== "number" || !Array.isArray(result.candidates)) {
      throw new Error("the answer was not a walk result");
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
