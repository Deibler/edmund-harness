/**
 * Fire-time validation for the ghost's submit_decision tool — split out of
 * mcp-server.ts so tests can import it without starting the stdio server.
 *
 * A bad time comes back to the model as a tool ERROR it must fix and
 * retry, instead of the harness silently moving (or dropping) the fire:
 *   - fire_at_ms in the past         → the wrong-year arithmetic bug
 *   - fire_at_ms > 14 days out       → same bug, other direction
 *   - expiry not after fire          → dead-on-arrival brief
 *   - fire outside the chat's allowed hours → names the next window opening
 */

import { homeWallClockMs } from "../util/clock.ts";
import { nextActiveStartMs } from "./budget.ts";

export type TimeGuard = {
  activeHours: Array<{ dow: string; start: string; end: string }>;
  timezone: string;
} | null;

const MAX_FIRE_DELAY_MS = 14 * 24 * 3_600_000;

/** How a forced tick sends: as soon as the brief is ready, or when the ghost says. */
export type ForcedMode = "asap" | "pick" | null;

/** GHOST_FORCED as think.ts sets it; anything else is an ordinary tick. */
export function parseForcedMode(raw: string | undefined): ForcedMode {
  return raw === "asap" || raw === "pick" ? raw : null;
}

/**
 * On a forced tick the operator has already decided to act, so act:false is
 * turned back to the model with what to do instead. Returns that message, or
 * null when the decision may stand. The prompt asks for the same thing; this
 * is what holds it.
 */
export function forcedRefusal(mode: ForcedMode, act: boolean): string | null {
  if (mode === null || act) return null;
  return "The operator asked for this message personally, so this tick ends in act:true: whether to reach out is not yours to decide this time. Pick the best real move you can find for this person (their person file, their open items, what they have been talking about, the operator's nudge if there is one) and call submit_decision again with act:true and a brief for it. If nothing stands out, say so in the brief and suggest the lightest honest move; the main model takes it from there.";
}

/** Returns an error string for the model to retry on, or null when the
 *  scheduling fields are acceptable. */
export function validateFireTime(
  fireAtMs: number | undefined,
  expiresAtMs: number | undefined,
  nowMs: number,
  guard: TimeGuard,
): string | null {
  if (fireAtMs === undefined) return null; // "now" is always valid
  if (fireAtMs < nowMs - 60_000) {
    return `fire_at_ms=${fireAtMs} is IN THE PAST (now=${nowMs}). You must compute it as now + offset using the TIME_CONTEXT epoch anchors — never derive an absolute epoch from a calendar date. Retry with a corrected fire_at_ms.`;
  }
  if (fireAtMs > nowMs + MAX_FIRE_DELAY_MS) {
    return `fire_at_ms=${fireAtMs} is more than 14 days out (now=${nowMs}) — almost certainly a date-arithmetic error. Compute as now + offset and retry; if the hook genuinely lands weeks away, submit act:false with a snooze instead and let a future tick re-find it.`;
  }
  if (expiresAtMs !== undefined && expiresAtMs <= fireAtMs) {
    return `expires_at_ms=${expiresAtMs} is not after fire_at_ms=${fireAtMs} — the fire would be dead on arrival. Retry with expires_at_ms comfortably after the fire time (or omit it for fire+24h).`;
  }
  if (guard && guard.activeHours.length > 0) {
    const prefs = {
      activeHours: guard.activeHours as never,
      timezone: guard.timezone,
    };
    const opening = nextActiveStartMs(prefs, fireAtMs);
    if (opening !== null && opening !== fireAtMs) {
      return `fire_at_ms=${fireAtMs} falls OUTSIDE this chat's allowed hours (${guard.timezone}: ${guard.activeHours.map((w) => `${w.dow} ${w.start}-${w.end}`).join(", ")}). The next window opens at epoch-ms ${opening}. Retry with a fire_at_ms inside a window — e.g. the opening value plus however far into the window you want it.`;
    }
  }
  return null;
}

/**
 * 'YYYY-MM-DD HH:MM' (Eastern wall clock) to epoch ms, or null if malformed.
 * The model hand-computing epoch ms is how a safety check-in meant for
 * 6:15 pm was queued for 7:15 pm on 2026-10-24: it used Eastern Standard
 * Time a week before daylight saving ended. The conversion belongs in code.
 */
export function parseEasternWallClock(text: string): number | null {
  const m = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return homeWallClockMs(y, mo, d, h, mi);
}
