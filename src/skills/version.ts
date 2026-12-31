import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";

/**
 * Which text of a skill is on disk, and since when.
 *
 * A conversation that read a skill last week has no way to know the skill
 * was rewritten yesterday: a read was recorded as a name and a time, and a
 * skill had no version to compare it with. On 2026-11-30 the printing skill
 * gained eleven reference files and a required step, and the three chats
 * that print went on working from what they remembered.
 *
 * The version is a hash of everything a read of the skill leads to, which is
 * its whole folder: the manifest, the local overlay, references, scripts,
 * templates. A manifest hash alone would have missed that day's change.
 * Skill folders are small (the largest held 26 files and 393 KB when this
 * was written) and nothing writes working data into one; what tools leave
 * behind there (`__pycache__`, dot files) is skipped. File times are used
 * only to skip rehashing, never as the version: a checkout or a copy moves a
 * file's time and changes nothing in it.
 *
 * A manifest's frontmatter is left out. It is the catalogue's line about the
 * skill (name, description, when to use it), shown wherever skills are
 * listed, and rewording it changes nothing a conversation has to read again.
 */

export type SkillVersion = {
  /** Short content hash. */
  v: string;
  /** The newest time on any hashed file. A hint, not the date of a change. */
  newestFileMs: number;
};

/** The manifests: the file a read returns. Their frontmatter is not part of the version. */
const MANIFESTS = ["SKILL.md", "SKILL.local.md"];
const SKIPPED_FOLDERS = new Set(["__pycache__", "node_modules"]);
/** A file larger than this is counted by its size, not read. */
const MAX_READ_BYTES = 2_000_000;
/** A folder with more files than this is a data dump, not a skill; the rest is ignored. */
const MAX_FILES = 2_000;
const MAX_DEPTH = 6;

type Found = { path: string; size: number; mtimeMs: number };

function collect(dir: string, out: Found[], depth: number): void {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (out.length >= MAX_FILES) return;
    if (name.startsWith(".") || SKIPPED_FOLDERS.has(name)) continue;
    const path = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) collect(path, out, depth + 1);
    else if (st.isFile()) out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
  }
}

const FRONTMATTER = /^---\n[\s\S]*?\n---\n?/;

const hashed = new Map<string, { signature: string; version: SkillVersion }>();

/** The version of the skill in `dir`, or null when it has no manifest. */
export function skillVersion(dir: string): SkillVersion | null {
  const files: Found[] = [];
  collect(dir, files, 0);
  if (!files.some((f) => MANIFESTS.includes(relative(dir, f.path)))) return null;
  // Names, sizes and times say whether anything can have changed; only then
  // are the files read again.
  const signature = files.map((f) => `${f.path}:${f.size}:${f.mtimeMs}`).join("|");
  const known = hashed.get(dir);
  if (known?.signature === signature) return known.version;
  const hash = createHash("sha256");
  for (const f of files) {
    const name = relative(dir, f.path);
    hash.update(`${name}\0`);
    if (f.size <= MAX_READ_BYTES) {
      try {
        if (MANIFESTS.includes(name))
          hash.update(readFileSync(f.path, "utf8").replace(FRONTMATTER, ""));
        else hash.update(readFileSync(f.path));
      } catch {
        hash.update(`unread:${f.size}`);
      }
    } else hash.update(`large:${f.size}`);
    hash.update("\0");
  }
  const version = {
    v: hash.digest("hex").slice(0, 16),
    newestFileMs: Math.max(...files.map((f) => f.mtimeMs)),
  };
  hashed.set(dir, { signature, version });
  return version;
}

/**
 * When each version was first seen. Append-only, one short line each, because
 * several tool servers write it at once (one per live conversation) and a
 * rewrite of a shared file would lose lines.
 */
type Sighting = { skill: string; v: string; at_ms: number };

function sightingsPath(dataDir: string): string {
  return join(dataDir, "state", "skill-versions.jsonl");
}

function readSightings(dataDir: string): Sighting[] {
  const p = sightingsPath(dataDir);
  if (!existsSync(p)) return [];
  const out: Sighting[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line) as Sighting;
      if (typeof s.skill === "string" && typeof s.v === "string" && typeof s.at_ms === "number")
        out.push(s);
    } catch {
      // A torn line from a crashed append. Skip it, keep the rest.
    }
  }
  return out;
}

/**
 * Since when the skill has had this text.
 *
 * The first time a skill is seen at all there is nothing to compare with, so
 * its newest file time stands in: reads recorded before versions existed
 * carry only a time, and this is what they are held against. After that a
 * new version dates from the moment it is first seen, which a moved file
 * time cannot fake. Never throws: an unreadable or unwritable record answers
 * with the file time.
 */
export function versionSince(
  dataDir: string,
  skill: string,
  version: SkillVersion,
  now = Date.now(),
): number {
  try {
    const mine = readSightings(dataDir).filter((s) => s.skill === skill);
    const last = mine.at(-1);
    if (last && last.v === version.v) {
      // Two servers can both record a first sighting: the earliest of the
      // run of lines that ends the record is when it began.
      let since = last.at_ms;
      for (let i = mine.length - 1; i >= 0 && mine[i]?.v === version.v; i--)
        since = Math.min(since, mine[i]?.at_ms ?? since);
      return since;
    }
    const at_ms = last ? now : Math.min(now, Math.round(version.newestFileMs));
    const p = sightingsPath(dataDir);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `${JSON.stringify({ skill, v: version.v, at_ms } satisfies Sighting)}\n`);
    return at_ms;
  } catch {
    return Math.round(version.newestFileMs);
  }
}

/**
 * Keep the record small: each skill's current sighting, and the older ones
 * from the last `keepDays`. Called from the lifecycle pass, the one place
 * with a single writer.
 */
export function pruneSightings(dataDir: string, keepDays: number, now = Date.now()): number {
  const p = sightingsPath(dataDir);
  if (!existsSync(p)) return 0;
  const all = readSightings(dataDir);
  const cutoff = now - keepDays * 86_400_000;
  const lastOf = new Map<string, number>();
  all.forEach((s, i) => lastOf.set(s.skill, i));
  const kept = all.filter((s, i) => s.at_ms >= cutoff || lastOf.get(s.skill) === i);
  atomicWriteFileSync(p, kept.map((s) => `${JSON.stringify(s)}\n`).join(""), {
    maxBytes: Number.POSITIVE_INFINITY,
  });
  return kept.length;
}
