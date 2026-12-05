import { readBinaryPlist } from "./bplist.ts";

/**
 * macOS auto-transcribes iMessage voice notes and stashes the text in
 * `attachment.user_info` as a bplist under the "audio-transcription" key.
 *
 * Read in process (`bplist.ts`). It was `plutil -extract` in a child process,
 * run synchronously on the daemon's thread by the watcher and the indexer for
 * every row that had the blob. Checked against `plutil` on 2026-12-05 over
 * every blob in a real chat.db: 10,120 read without an error in 27 ms in all,
 * the 30 transcripts identical, and none found where `plutil` found none.
 *
 * Returns null if no transcript is present (older devices, non-audio
 * attachments, or voice notes still processing on-device).
 */
export function extractAppleTranscript(userInfo: Uint8Array | null | undefined): string | null {
  if (!userInfo || userInfo.length === 0) return null;
  let top: unknown;
  try {
    top = readBinaryPlist(userInfo);
  } catch {
    return null;
  }
  if (!top || typeof top !== "object" || Array.isArray(top)) return null;
  const text = Object.hasOwn(top, "audio-transcription")
    ? (top as Record<string, unknown>)["audio-transcription"]
    : null;
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}
