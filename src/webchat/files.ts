import { constants, copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * The files of a conversation's website side.
 *
 * Kept as copies, for the reason Messages keeps its own: what was sent stays
 * what it was when the original is edited, tidied away or written over. On one
 * volume a copy is a clone and costs nothing until either side changes.
 */

export type StoredFile = { path: string; name: string; bytes: number };

/** An upload is sent within minutes or not at all. */
const UNSENT_MS = 24 * 3_600_000;

/** Beside the slots, so that an erase takes the lighter copies with the files. */
const PREVIEWS = "previews";

/** What a conversation's folder is called. */
export function folderName(sessionKey: string): string {
  return new Bun.CryptoHasher("sha256").update(sessionKey).digest("hex").slice(0, 24);
}

function folderFor(dataDir: string, sessionKey: string): string {
  return join(resolve(dataDir), "webchat", folderName(sessionKey));
}

/** Where a conversation's lighter copies of its files are kept. */
export function previewFolder(dataDir: string, sessionKey: string): string {
  return join(folderFor(dataDir, sessionKey), PREVIEWS);
}

/**
 * What takes no room on the screen or turns the text round, line breaks of
 * every kind included. The two joiners stay: emoji and some scripts need them.
 */
const UNSEEN = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** A name safe to use as one path segment and to show, or a plain one. */
export function plainFileName(name: string): string {
  const cleaned = basename(name.replaceAll("\\", "/"))
    .replace(UNSEEN, "")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) return "file";
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : "";
  return `${cleaned.slice(0, 120 - ext.length)}${ext}`;
}

/** An empty folder of its own for one file, so that names never collide. */
export function newFileSlot(dataDir: string, sessionKey: string, name: string): string {
  const dir = join(folderFor(dataDir, sessionKey), crypto.randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, plainFileName(name));
}

/** Keep a copy of a file the assistant is sending. */
export function keepFile(dataDir: string, sessionKey: string, source: string): StoredFile {
  const path = newFileSlot(dataDir, sessionKey, basename(source));
  copyFileSync(source, path, constants.COPYFILE_FICLONE);
  return { path, name: basename(path), bytes: statSync(path).size };
}

/** Whether a path is one of this conversation's own files. */
export function isOwnFile(dataDir: string, sessionKey: string, path: string): boolean {
  return path.startsWith(`${folderFor(dataDir, sessionKey)}/`) && !path.includes("/../");
}

/** The name of the folder a slot is in: how a browser refers to its upload. */
export function slotId(path: string): string {
  return basename(dirname(path));
}

/** The file in one slot of this conversation, or null. */
export function fileInSlot(dataDir: string, sessionKey: string, id: string): StoredFile | null {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  try {
    const dir = join(folderFor(dataDir, sessionKey), id);
    const [name] = readdirSync(dir);
    if (!name) return null;
    const path = join(dir, name);
    return { path, name, bytes: statSync(path).size };
  } catch {
    return null;
  }
}

/** Remove the uploads nobody sent in a day. Returns how many. */
export function tidyFiles(
  dataDir: string,
  sessionKey: string,
  sent: ReadonlySet<string>,
  now = Date.now(),
): number {
  const folder = folderFor(dataDir, sessionKey);
  let removed = 0;
  for (const id of namesIn(folder)) {
    const slot = join(folder, id);
    if (id === PREVIEWS || sent.has(id) || now - modifiedAt(slot) <= UNSENT_MS) continue;
    rmSync(slot, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

export type Kept = { bytes: number; files: number };

/** What each conversation keeps here, by its folder. Walks all of it. */
export function filesKept(dataDir: string): Map<string, Kept> {
  const all = join(resolve(dataDir), "webchat");
  const kept = new Map<string, Kept>();
  for (const folder of namesIn(all)) {
    if (!/^[0-9a-f]{24}$/.test(folder)) continue;
    const now = { bytes: 0, files: 0 };
    for (const id of namesIn(join(all, folder))) {
      for (const name of namesIn(join(all, folder, id))) {
        now.bytes += statSync(join(all, folder, id, name), QUIET)?.size ?? 0;
        if (id !== PREVIEWS) now.files++;
      }
    }
    kept.set(folder, now);
  }
  return kept;
}

const QUIET = { throwIfNoEntry: false } as const;
const modifiedAt = (path: string): number => statSync(path, QUIET)?.mtimeMs ?? Date.now();

/** Nothing for a folder that is not there, or that went while it was being looked through. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Remove everything kept for a conversation. */
export function eraseFiles(dataDir: string, sessionKey: string): void {
  rmSync(folderFor(dataDir, sessionKey), { recursive: true, force: true });
}
