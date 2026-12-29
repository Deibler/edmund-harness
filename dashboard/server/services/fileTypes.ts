import { extname } from "node:path";

/** What a file is, from its name: one table for every page that lists or serves files. */

export type FileKind = "image" | "video" | "audio" | "other";

const TYPES: Record<string, readonly [FileKind, string]> = {
  ".png": ["image", "image/png"],
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".webp": ["image", "image/webp"],
  ".gif": ["image", "image/gif"],
  ".heic": ["image", "image/heic"],
  ".mp4": ["video", "video/mp4"],
  ".mov": ["video", "video/quicktime"],
  ".webm": ["video", "video/webm"],
  ".m4v": ["video", "video/x-m4v"],
  ".caf": ["audio", "audio/x-caf"],
  ".m4a": ["audio", "audio/mp4"],
  ".mp3": ["audio", "audio/mpeg"],
  ".wav": ["audio", "audio/wav"],
  ".flac": ["audio", "audio/flac"],
  ".ogg": ["audio", "audio/ogg"],
  ".aac": ["audio", "audio/aac"],
};

export function kindOf(path: string): FileKind {
  return TYPES[extname(path).toLowerCase()]?.[0] ?? "other";
}

export function mimeOf(path: string): string {
  return TYPES[extname(path).toLowerCase()]?.[1] ?? "application/octet-stream";
}
