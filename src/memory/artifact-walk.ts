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
 * both the files to index and the count the coverage bar wants. It also says
 * which of the files the index holds should no longer be in it, so what is
 * indexed and what is removed are decided by one rule in one place.
 */
import { type Dirent, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPENDENCY_DIRS, underDependencyDir } from "../persona/sandbox.ts";
import { withoutProcessLog } from "../util/log-instrument.ts";

/** Files a machine rewrites on a clock: their text is state, not anything
 *  someone would recall. The kitchen drain rewrites each site's pending.json
 *  on every pass as its heartbeat, so indexing them re-embedded three files a
 *  minute, every minute (2026-09-24). Matched on the file name. */
const MACHINE_STATE_FILES = new Set(["pending.json"]);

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

export type ArtifactCandidate = {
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
  /** Files the index holds rows for, to be asked about, with the time each had. */
  check?: Array<{ path: string; mtime: number }>;
};

export type ArtifactWalkResult = {
  /** Every indexable file under the roots, whatever its time. */
  total: number;
  /** The `cap` oldest files changed after the watermark, oldest first. */
  candidates: ArtifactCandidate[];
  /** Of the files asked about: deleted, or of a kind that is not indexed. */
  drop: string[];
  /** Where a deleted one is now, when it was only moved. */
  moved: ArtifactCandidate[];
};

const SKIP_DIRS: ReadonlySet<string> = new Set([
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

/**
 * True for a folder that is a copy of something kept elsewhere: a git worktree
 * (its `.git` is a file), a clone (its repository has a remote), or a tool's
 * cache (`CACHEDIR.TAG`, which uv, cargo and others leave). A repository with
 * no remote was started here and is indexed.
 *
 * By 2026-12-31 the sandboxes held 65 worktrees and 40 clones, most of them of
 * this repository: 102,600 of the index's 290,000 files, 43% of its rows. They
 * took places in recall from what was written for somebody, and every start
 * loaded them.
 */
function isCopy(dir: string, entries: Dirent[]): boolean {
  const git = entries.find((e) => e.name === ".git");
  if (git?.isFile()) return true;
  if (entries.some((e) => e.name === "CACHEDIR.TAG")) return true;
  if (!git) return false;
  try {
    return /^\s*\[remote /m.test(readFileSync(join(dir, ".git", "config"), "utf8"));
  } catch {
    return false;
  }
}

/** Visits every indexable file below `root`. Returns the copies it passed over. */
function walkArtifacts(
  root: string,
  exts: Set<string>,
  visit: (path: string, mtime: number) => void,
): Set<string> {
  const copies = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (dir !== root && isCopy(dir, entries)) {
      copies.add(dir);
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
      visit(p, mtime);
    }
  }
  return copies;
}

/**
 * Deleted, and not merely out of sight: the nearest thing above it that is
 * still there is a folder that can be looked into. Above a file on a disk that
 * is not plugged in there is a link that leads nowhere.
 */
function isDeleted(path: string): boolean {
  let at = path;
  for (;;) {
    try {
      return !lstatSync(at).isSymbolicLink() && at !== path;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(at) === at) return false;
      at = dirname(at);
    }
  }
}

function under(path: string, root: string, folders: ReadonlySet<string>): boolean {
  for (let at = dirname(path); at.length > root.length; at = dirname(at)) {
    if (folders.has(at)) return true;
  }
  return false;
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
  const found = new Map<string, ArtifactCandidate>();
  const copies = new Set<string>();
  for (const { dir, chatGuid } of request.roots) {
    const passed = walkArtifacts(dir, exts, (path, mtime) => {
      found.set(path, { path, mtime, sessionDir: dir, chatGuid });
    });
    for (const copy of passed) copies.add(copy);
  }
  const candidates = [...found.values()]
    .filter((f) => f.mtime > request.watermark)
    .sort((a, b) => a.mtime - b.mtime)
    .slice(0, request.cap);

  const drop: string[] = [];
  const deleted = new Set<string>();
  const nameAndTime = (path: string, mtime: number) => `${Math.round(mtime)} ${basename(path)}`;
  for (const { path, mtime } of request.check ?? []) {
    if (found.has(path)) continue;
    const root = request.roots.find((r) => path.startsWith(`${r.dir}/`));
    // Of a sandbox that was not walked: nothing is known about it.
    if (!root) continue;
    if (
      under(path, root.dir, copies) ||
      underDependencyDir(path) ||
      MACHINE_STATE_FILES.has(basename(path).toLowerCase())
    ) {
      drop.push(path);
    } else if (isDeleted(path)) {
      drop.push(path);
      deleted.add(nameAndTime(path, mtime));
    }
  }
  const moved: ArtifactCandidate[] = [];
  if (deleted.size > 0) {
    for (const f of found.values()) {
      // Once for each: a file copied to five places was not moved five times.
      if (deleted.delete(nameAndTime(f.path, f.mtime))) moved.push(f);
    }
  }
  return { total: found.size, candidates, drop, moved };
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
    if (
      typeof result.total !== "number" ||
      ![result.candidates, result.drop, result.moved].every(Array.isArray)
    ) {
      throw new Error("the answer was not a walk result");
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
