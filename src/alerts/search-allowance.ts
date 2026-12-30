/**
 * Tell the operator before web search runs out, and when it has.
 *
 * On 2026-12-23 the search key reached its monthly limit and every search
 * failed for a day and a half with nobody told: a failed tool call is the
 * model's to work around, so it never reached the alerts. The tool server
 * now writes down what each answer said about the account
 * (`writeSearchStanding`), and this reads it after a turn.
 */
import { log } from "../util/log.ts";
import { BRAVE_KEPT_PERCENT, readSearchStanding } from "../web/search.ts";

/** Told once this much of the month's allowance is used. */
const WARN_AT_PERCENT = 80;
/** A standing older than this says nothing about now. */
const STANDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Longer than a month: a mark is named with its month, so it is told once. */
const ONCE_MS = 32 * 24 * 60 * 60 * 1000;
const DAILY_MS = 24 * 60 * 60 * 1000;

type Alert = {
  notify(p: { category: string; error: string; everyMs?: number }): Promise<boolean>;
};

const day = (ms: number) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** What the operator is told about this standing, or null for nothing. */
export function searchAlert(
  dataDir: string,
  now: number,
): { text: string; everyMs: number } | null {
  const standing = readSearchStanding(dataDir);
  if (!standing || now - standing.atMs > STANDING_MAX_AGE_MS) return null;
  const { allowance, trouble } = standing;
  const resets = allowance?.resetsAtMs ? ` It starts over ${day(allowance.resetsAtMs)}.` : "";
  // The first 120 characters are what tells one alert from another, so
  // nothing that changes from search to search may stand there.
  if (trouble === "spent") {
    return {
      text: `Web search is out: the Brave key's allowance for the month is used up.${resets} Until then ordinary searches go to the other engines, and there are no news, image or video ones. To bring it back now, raise the limit or change plans at api-dashboard.search.brave.com.`,
      everyMs: DAILY_MS,
    };
  }
  if (trouble === "key") {
    return {
      text: `Web search is out: Brave does not accept the search key. It said: ${standing.said ?? "nothing more"} The key is [keys].brave in config.toml.`,
      everyMs: DAILY_MS,
    };
  }
  if (!allowance || allowance.limit <= 0) return null;
  const used = 100 * (1 - allowance.remaining / allowance.limit);
  if (used < WARN_AT_PERCENT) return null;
  const until = allowance.resetsAtMs ? ` for the month ending ${day(allowance.resetsAtMs)}` : "";
  return {
    text: `Web search has used over ${WARN_AT_PERCENT}% of its allowance${until}. The last ${BRAVE_KEPT_PERCENT}% is kept for news, images and videos, and ordinary searches go to the other engines. Left now: ${allowance.remaining} of ${allowance.limit}.`,
    everyMs: ONCE_MS,
  };
}

/** Called after a turn. Never throws. */
export async function watchSearchAllowance(
  dataDir: string,
  alert: Alert | null,
  now = Date.now(),
): Promise<boolean> {
  try {
    if (!alert) return false;
    const due = searchAlert(dataDir, now);
    if (!due) return false;
    return await alert.notify({
      category: "web search",
      error: due.text,
      everyMs: due.everyMs,
    });
  } catch (err) {
    log.warn("tool", "could not check the search allowance", {
      error: (err as Error).message.slice(0, 200),
    });
    return false;
  }
}
