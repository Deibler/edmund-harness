/**
 * What a conversation is told about the scheduled jobs that ran in a session
 * of their own (CronJob.context "fresh") since its last turn.
 *
 * Such a job sends to the chat as itself, but its words are in its own model
 * session, not the conversation's. Without this the conversation would meet
 * a reply to something it does not know it said.
 */
import { envelopeStamp } from "../util/clock.ts";
import type { CronStore } from "./store.ts";

const BLOCK_BYTES = 1_500;

function clip(text: string, n: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** The block for the top of the turn's envelope, or null. Takes the notes. */
export function freshFireBlock(
  crons: Pick<CronStore, "takeFreshFireNotes">,
  sessionKey: string,
): string | null {
  const { notes, dropped } = crons.takeFreshFireNotes(sessionKey);
  const told = notes.filter((n) => n.sends.length > 0);
  if (told.length === 0) return null;
  const head =
    "Your scheduled jobs that run on their own (fresh context) sent these here since your last turn. You said them; the conversation's record does not show them:";
  const lines: string[] = [];
  let used = Buffer.byteLength(head);
  let left = dropped;
  // Newest first into the room there is, shown oldest first.
  for (const n of [...told].reverse()) {
    const line = `- ${envelopeStamp(new Date(n.startedMs))}, job "${clip(n.event, 60)}": ${n.sends
      .map((s) => `"${clip(s, 240)}"`)
      .join(" then ")}`;
    const cost = Buffer.byteLength(line) + 1;
    if (used + cost > BLOCK_BYTES) {
      left += 1;
      continue;
    }
    used += cost;
    lines.unshift(line);
  }
  if (lines.length === 0) return null;
  if (left > 0) lines.push(`(${left} more not shown)`);
  return [head, ...lines].join("\n");
}
