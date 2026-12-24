import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

/**
 * Path helpers for per-session media. Keeps every artifact scoped to the
 * conversation's sandbox so the model (and a human reviewer) can look back
 * at everything produced or received for this thread in one place.
 *
 * Layout under sandbox/<id>/:
 *   images/           generated + edited images
 *   voice-memos/      generated TTS audio
 *   videos/           generated videos
 *   received-images/  inbound images (copied from Messages/Attachments)
 *   received-videos/  inbound videos
 *   received-audio/   inbound voice notes + audio files
 *   received-files/   anything else the user sent (PDFs, docs, etc.)
 */

type MediaKind =
  | "images"
  | "voice-memos"
  | "videos"
  | "received-images"
  | "received-videos"
  | "received-audio"
  | "received-files";

function mediaSubdir(sandboxPath: string, kind: MediaKind): string {
  const dir = join(sandboxPath, kind);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function generatedPath(
  sandboxPath: string,
  kind: "images" | "voice-memos" | "videos",
  extension: string,
  label?: string,
): string {
  const dir = mediaSubdir(sandboxPath, kind);
  const stamp = filenameStamp(new Date());
  const tag = label ? `_${slugify(label)}` : "";
  const ext = extension.startsWith(".") ? extension : `.${extension}`;
  return join(dir, `${stamp}${tag}${ext}`);
}

function receivedBucket(sourcePath: string): MediaKind {
  const ext = extname(sourcePath).toLowerCase().slice(1);
  if (IMAGE_EXT.has(ext)) return "received-images";
  if (VIDEO_EXT.has(ext)) return "received-videos";
  if (AUDIO_EXT.has(ext)) return "received-audio";
  return "received-files";
}

/** Where a received file is copied to: the first name no other file has taken. */
export function receivedPath(sandboxPath: string, sourcePath: string, messageDate: Date): string {
  mediaSubdir(sandboxPath, receivedBucket(sourcePath));
  const copies = receivedCopies(sandboxPath, sourcePath, messageDate);
  const { size } = statSync(sourcePath);
  const free = (path: string) => !existsSync(path) || statSync(path).size === size;
  return copies.find(free) ?? copies[0]!;
}

/** Several photos can come in the same second under the same name (17 of 5,713 did). */
const SAME_NAME = 9;

/** Every name the copy of a received file can have, the usual one first. Creates nothing. */
export function receivedCopies(
  sandboxPath: string,
  sourcePath: string,
  messageDate: Date,
): string[] {
  const first = receivedCopy(sandboxPath, sourcePath, messageDate);
  const ext = extname(first);
  const stem = first.slice(0, first.length - ext.length);
  const others = Array.from({ length: SAME_NAME - 1 }, (_, i) => `${stem}_${i + 2}${ext}`);
  return [first, ...others];
}

/**
 * A file somebody sent, as the model is told of it. A file can be named
 * anything, `$(…)` included, and the model puts paths into shell commands. So
 * it is given the path of the copy, which we named, and apart from it, as a
 * quoted string, the name it came under.
 */
export function describeFile(source: string, copy?: string): string {
  const name = basename(source);
  const quoted = JSON.stringify(name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").slice(0, 120));
  if (copy) return copy.endsWith(`_${name}`) ? copy : `${copy} (sent as ${quoted})`;
  if (/^[\w .-]+$/.test(name)) return source;
  return `${dirname(source)} (the file in this folder sent as ${quoted})`;
}

/** The same for a file of an earlier message: its copy, when one was made. */
export function describeReceived(sandboxPath: string, source: string, messageDate: Date): string {
  const size = statSync(source, { throwIfNoEntry: false })?.size;
  const copies = receivedCopies(sandboxPath, source, messageDate).filter((p) => existsSync(p));
  const own = copies.find((p) => size === undefined || statSync(p).size === size);
  return describeFile(source, own);
}

function receivedCopy(sandboxPath: string, sourcePath: string, messageDate: Date): string {
  const stamp = filenameStamp(messageDate);
  // Keep original basename for recognizability, prefix with timestamp for
  // chronological ordering.
  const base = sourcePath.split("/").pop() ?? "attachment";
  return join(sandboxPath, receivedBucket(sourcePath), `${stamp}_${sanitizeFilename(base)}`);
}

function filenameStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function sanitizeFilename(s: string): string {
  return s.replace(/[^\w.\-]+/g, "_").slice(0, 120);
}

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "heic", "heif", "webp", "bmp", "tiff"]);
const VIDEO_EXT = new Set(["mov", "mp4", "m4v", "mpeg", "mpg", "webm", "avi", "mkv"]);
const AUDIO_EXT = new Set(["caf", "m4a", "mp3", "wav", "flac", "ogg", "aac", "amr"]);
