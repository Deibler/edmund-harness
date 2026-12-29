import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type SessionKey,
  chatIdFromKey,
  isGroupSession,
  normalizeHandle,
} from "../sessions/key.ts";

/**
 * Per-session scratch workspace at `sandbox/<slug>/`. Auto-created on first
 * message in a session. The model has full filesystem access here (bypassed
 * permissions) and is responsible for keeping it organized — create subdirs
 * for distinct projects, prune what's stale.
 *
 * Slug format:
 *   - Groups: `group_<chatGuidSlug>`
 *   - DMs:    `dm_<handleSlug>`
 *
 * Using a deterministic slug (not a hash) so directories are human-readable
 * from the filesystem. Two email addresses can come to one slug (a.b@… and
 * a_b@…), as with person files (model/persona.ts): whoever has the folder
 * keeps it, and the other one's name gets a mark.
 */

/** In a folder of someone known by an address: the mark of whose it is. */
export const OWNER_FILE = ".owner";

/** Resolved per call (not at import) so tests can point it at a temp dir
 *  via EDMUND_SANDBOX_ROOT — unit tests were writing ghost decisions into
 *  the REAL sandbox/ tree (543 fake rows polluting telemetry). */
function sandboxRoot(): string {
  return process.env.EDMUND_SANDBOX_ROOT ?? resolve(process.cwd(), "sandbox");
}

export function ensureSandbox(sessionKey: SessionKey, displayName: string | null): string {
  const dir = sandboxDir(sessionKey);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/README.md`, scaffoldReadme(sessionKey, displayName));
  }
  const whose = markOf(sessionKey);
  if (!whose) return dir;
  try {
    writeFileSync(`${dir}/${OWNER_FILE}`, whose, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  // Another's first message may have made it at the same moment, and it is theirs.
  return sandboxDir(sessionKey) === dir ? dir : ensureSandbox(sessionKey, displayName);
}

export function sandboxDir(sessionKey: SessionKey): string {
  const prefix = isGroupSession(sessionKey) ? "group" : "dm";
  const dir = `${sandboxRoot()}/${prefix}_${slug(chatIdFromKey(sessionKey))}`;
  const whose = markOf(sessionKey);
  if (!whose) return dir;
  const apart = `${dir}-${whose.slice(0, 16)}`;
  if (existsSync(apart)) return apart;
  const owner = ownerOf(dir);
  return owner === null || owner === whose ? dir : apart;
}

/** Only an address can share a slug: a number is the same number however it is written. */
function markOf(sessionKey: SessionKey): string | null {
  const handle = normalizeHandle(chatIdFromKey(sessionKey));
  if (isGroupSession(sessionKey) || !handle.includes("@")) return null;
  return new Bun.CryptoHasher("sha256").update(handle).digest("hex");
}

/** Whose a folder is: by its mark, or by the README of one made before there were marks. */
function ownerOf(dir: string): string | null {
  const read = (name: string) => {
    try {
      return readFileSync(`${dir}/${name}`, "utf8");
    } catch {
      return "";
    }
  };
  const mark = read(OWNER_FILE).trim();
  if (mark) return mark;
  const key = /session key: `([^`]+)`/.exec(read("README.md"))?.[1];
  return key ? markOf(key as SessionKey) : null;
}

/**
 * Directory names that hold dependency or build trees rather than anything
 * a person or the model authored. Every walker over the sandbox (the recall
 * indexer, the portal file list) skips these at any depth. One list on
 * purpose: the portal skipped them and the indexer did not, and by
 * 2026-09-04 vendored Python was 60% of the recall index (105k of 174k rows).
 */
export const DEPENDENCY_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  "site-packages",
  "cadlib",
  "pylib",
]);

/** True when any path segment is a dependency tree. Accepts an index ref
 *  (`artifact:/abs/path#seq`) as well as a plain path. */
export function underDependencyDir(path: string): boolean {
  return path.split("/").some((seg) => DEPENDENCY_DIRS.has(seg));
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function scaffoldReadme(sessionKey: SessionKey, displayName: string | null): string {
  const kind = isGroupSession(sessionKey) ? "group chat" : "DM";
  const who = displayName ? ` with ${displayName}` : "";
  return [
    `# Sandbox — ${kind}${who}`,
    "",
    "Your private workspace for this conversation. Full filesystem access.",
    "",
    "## How to use",
    "",
    "- Make a subdirectory per distinct project (`webpage-birthday/`, `notes-2026-04/`).",
    "- Keep it tidy: when a project is done or abandoned, delete its folder.",
    "- Nothing here is visible to other conversations — it's scoped to this thread only.",
    "- If you build something shareable (a webpage, an image, a PDF), you can send it back with `send_attachment`.",
    "",
    "## What not to put here",
    "",
    "- Cross-conversation memory — that goes in the person file, not here.",
    "- Anything you want to remember in future sessions — use `remember_about_person`.",
    "",
    `_Auto-generated on first message; session key: \`${sessionKey}\`._`,
    "",
  ].join("\n");
}
