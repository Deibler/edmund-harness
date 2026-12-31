import type { SessionKey } from "./key.ts";

/**
 * One sender at a time for a session's queued reply.
 *
 * A turn, a recovery turn and the outbox drainer each read the queued reply,
 * send it and clear it, and a send takes seconds. Until 2026-12-31 only the
 * drainer kept a note of what it was sending, for itself, so any two of them
 * could send the same text. Whoever holds the outbox reads the row, sends it
 * and clears it before letting go; the next one reads the row again.
 */
const held = new Map<SessionKey, Promise<unknown>>();

/** Do `work` with the session's outbox held, after whoever has it now. */
export async function holdOutbox<T>(key: SessionKey, work: () => Promise<T>): Promise<T> {
  while (held.has(key)) await held.get(key);
  const running = work();
  held.set(
    key,
    running.catch(() => {}),
  );
  try {
    return await running;
  } finally {
    held.delete(key);
  }
}

/** Whether somebody is sending it now. */
export const outboxHeld = (key: SessionKey): boolean => held.has(key);
