import type { Config } from "../../../src/config/config.ts";
import type { CronJob } from "../../../src/cron/types.ts";
import {
  checkActiveHours,
  checkOutstandingFire,
  cooldownEndsAtMs,
  isContact,
  nextActiveStartMs,
} from "../../../src/ghost/budget.ts";
import { resolveIntensity } from "../../../src/ghost/intensity.ts";
import { type BrownNosePrefs, type FireRecord, snoozeActive } from "../../../src/ghost/prefs.ts";
import { decodeBrownNoseSystemEvent } from "../../../src/ghost/queue.ts";
import type {
  BnCheck,
  BnDecisionDto,
  BnDecisionKind,
  BnFireDto,
  BnFireResult,
  BnQueuedDto,
  BnStatus,
  BnStatusCode,
  BnWeek,
} from "../types.ts";

/**
 * What the Brown nose pages say about a chat, worked out from the same
 * functions the ghost's own gates use (src/ghost/budget.ts), so the page
 * and the ghost cannot disagree about why a chat is quiet.
 *
 * Everything here is pure: it is handed rows and returns words.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The queue's spacing between two messages the ghost chose (queue.ts). */
const SPACING_MS = 48 * HOUR;
/** A fire still undelivered and unlabelled this long after it started is
 *  past any main-model run: it was cut off. Until then it is being written. */
const WRITING_WINDOW_MS = 30 * 60_000;

/** A loose row of decisions.jsonl: the log has grown fields over time. */
export type StoredDecision = {
  act: boolean;
  tickAtMs: number;
  reason?: string;
  gate?: unknown;
  note?: string;
  snoozeUntilMs?: number;
  fireAtMs?: number;
  brief?: string;
  tags?: string[];
  expiresAtMs?: number;
  confidence?: string;
  contextFiles?: string[];
  trigger?: string;
  forced?: boolean;
  nudge?: string;
  ghostLeftNoBrief?: string;
  elapsedMs?: number;
  costUsd?: number;
  model?: string;
};

const RULE_REASON = /^(cooldown|active_hours|enabled|weekly_cap|outstanding_fire|no prefs)/;
const ERROR_REASON = /^(ghost spawn failed|parse error|decision file unreadable)/;
const NOTE_REASON = /^(prior ACT was NOT delivered|the queued message was NOT sent|dry-run)/;

/** What kind of line this is. `note` rows are the harness's own remarks
 *  about a decision that did not become a message, not looks at the chat. */
export function decisionKind(d: StoredDecision): BnDecisionKind {
  const reason = d.reason ?? "";
  if (d.note || NOTE_REASON.test(reason)) return "note";
  if (d.act) return "act";
  if (d.gate !== undefined || RULE_REASON.test(reason)) return "rule";
  if (reason.startsWith("pre-screen:")) return "prescreen_no";
  if (ERROR_REASON.test(reason)) return "error";
  return "ghost_no";
}

export function toDecisionDto(d: StoredDecision): BnDecisionDto {
  return {
    tickAtMs: d.tickAtMs,
    kind: decisionKind(d),
    reason: d.reason ?? null,
    brief: d.brief ?? null,
    tags: d.tags ?? [],
    fireAtMs: d.fireAtMs ?? null,
    expiresAtMs: d.expiresAtMs ?? null,
    confidence: d.confidence ?? null,
    contextFiles: d.contextFiles ?? [],
    snoozeUntilMs: d.snoozeUntilMs ?? null,
    trigger: d.trigger ?? null,
    forced: d.forced === true,
    nudge: d.nudge ?? null,
    ghostLeftNoBrief: d.ghostLeftNoBrief ?? null,
    elapsedMs: d.elapsedMs ?? null,
    costUsd: d.costUsd ?? null,
    model: d.model ?? null,
  };
}

/** What became of a fire, in one word. `delivered` already reflects the
 *  chat where the caller looked there (withLandingEvidence). */
export function fireResult(f: FireRecord, nowMs: number): BnFireResult {
  if (f.delivered) return "sent";
  if (f.outcome === "vetoed") return "kept_quiet";
  if (f.outcome === "error") return "failed";
  return nowMs - f.firedAtMs < WRITING_WINDOW_MS ? "writing" : "interrupted";
}

export function toFireDto(
  f: FireRecord,
  label: string,
  nowMs: number,
  sent: BnFireDto["sent"],
): BnFireDto {
  return {
    id: f.id,
    sessionKey: f.sessionKey,
    label,
    firedAtMs: f.firedAtMs,
    brief: f.brief,
    tags: f.tags,
    result: fireResult(f, nowMs),
    outcome: f.outcome,
    reactionGlyph: f.reactionGlyph,
    forced: f.forced === true,
    nudge: f.nudge ?? null,
    sent,
  };
}

export function toQueuedDto(job: CronJob, label: string): BnQueuedDto {
  const payload = decodeBrownNoseSystemEvent(job.systemEvent);
  return {
    jobId: job.id,
    sessionKey: job.sessionKey,
    label,
    nextFireMs: job.nextFireMs,
    createdAt: job.createdAt,
    brief: payload?.brief ?? "(unreadable payload)",
    tags: payload?.tags ?? [],
    expiresAtMs: payload?.expiresAtMs ?? null,
    confidence: payload?.confidence ?? null,
    forced: payload?.forced === true,
    nudge: payload?.nudge ?? null,
  };
}

/** The cap the gates use: the row's own, or the current intensity's if higher. */
export function effectiveWeeklyCap(prefs: BrownNosePrefs, config: Config): number {
  return Math.max(prefs.weeklyCap, resolveIntensity(config.brown_nose.intensity).weeklyCap);
}

/** Messages that reached them (or may still) in the trailing week. */
export function weeklyUsed(fires: FireRecord[], nowMs: number): number {
  return fires.filter((f) => f.firedAtMs >= nowMs - 7 * DAY && isContact(f, nowMs)).length;
}

export type ChatFacts = {
  config: Config;
  prefs: BrownNosePrefs | null;
  /** Newest first, as GhostPrefsStore.recentFires returns them. */
  fires: FireRecord[];
  lastInboundMs: number;
  queued: BnQueuedDto[];
  nowMs: number;
};

/**
 * The one thing most in the way of the ghost messaging this chat on its
 * own, in the order the gates would stop it.
 */
export function chatStatus(f: ChatFacts): BnStatus {
  const { prefs, nowMs } = f;
  const s = (
    code: BnStatusCode,
    label: string,
    detail: string,
    untilMs: number | null = null,
  ): BnStatus => ({ code, label, detail, untilMs });

  if (!f.config.brown_nose.enabled) {
    return s(
      "global_off",
      "Switched off everywhere",
      "Brownnosing is off in config ([brown_nose] enabled = false), so the ghost looks at no chat.",
    );
  }
  if (!prefs) {
    return s(
      "not_enrolled",
      "Not set up",
      "The ghost has never looked at this chat. It is set up with the defaults the first time it does, or when you force a brownnose.",
    );
  }
  if (!prefs.enabled) {
    return s(
      "off",
      "Off",
      prefs.disabledReason
        ? `Switched off: ${prefs.disabledReason}`
        : "Switched off for this chat.",
    );
  }
  if (prefs.activeHours.length === 0) {
    return s(
      "no_hours",
      "No allowed hours",
      "On, but with no allowed hours, which means never: nothing can be sent until hours are set.",
    );
  }
  const queued = f.queued[0];
  if (queued) {
    return s(
      "queued",
      "Message queued",
      "A message is waiting to go out. Nothing else is queued behind it.",
      queued.nextFireMs,
    );
  }
  const outstanding = checkOutstandingFire(f.fires, f.lastInboundMs, nowMs);
  if (!outstanding.ok) {
    const last = f.fires.find((x) => isContact(x, nowMs));
    return s(
      "waiting_reply",
      "Waiting on a reply",
      "The last proactive message has no answer yet. The ghost never sends a second one into silence; it is scored as ignored after 36 hours and normal pacing resumes.",
      last ? last.firedAtMs + 36 * HOUR : null,
    );
  }
  if (snoozeActive(prefs, f.lastInboundMs, nowMs)) {
    return s(
      "snoozed",
      "Left alone",
      "The ghost decided nothing will change here for a while and stopped looking. Any new message from them ends that at once.",
      prefs.snoozeUntilMs,
    );
  }
  const restEnds = cooldownEndsAtMs(prefs, f.fires, f.config.brown_nose.intensity, nowMs);
  if (restEnds !== null && restEnds > nowMs) {
    return s(
      "resting",
      "Resting",
      "Too soon after the last proactive message. The gap is set by the intensity, stretched when messages are ignored, and varied so it never lands on a rhythm.",
      restEnds,
    );
  }
  const cap = effectiveWeeklyCap(prefs, f.config);
  const used = weeklyUsed(f.fires, nowMs);
  if (used >= cap) {
    return s(
      "weekly_cap",
      "At this week's limit",
      `${used} of ${cap} proactive messages have reached them in the last 7 days.`,
    );
  }
  if (!checkActiveHours(prefs, nowMs).ok) {
    return s(
      "outside_hours",
      "Outside allowed hours",
      "The ghost only looks, and messages only go out, inside this chat's allowed hours.",
      nextActiveStartMs(prefs, nowMs),
    );
  }
  return s(
    "ready",
    "Ready",
    "Nothing is in the way. The ghost looks again after the chat has been quiet for a while, and at its next sweep.",
  );
}

/**
 * What forcing a brownnose on this chat will run into, said before the
 * operator presses the button: what stops it, what it waits for, and which
 * pacing rules it overrides. Empty when nothing is in the way.
 */
export function forceChecks(
  f: ChatFacts & {
    running: boolean;
    /** How a chat that has never been set up would start (enrollmentDefaults). */
    startsEnabled: boolean;
  },
): BnCheck[] {
  const { prefs, nowMs } = f;
  const out: BnCheck[] = [];
  if (f.running) {
    out.push({
      rule: "running",
      effect: "blocks",
      text: "The ghost is already working on this chat. Wait for it to finish.",
    });
  }
  if (!f.config.brown_nose.enabled) {
    out.push({
      rule: "global_off",
      effect: "blocks",
      text: "Brownnosing is switched off in config, so nothing is sent to anyone.",
    });
    return out;
  }
  if (!prefs) {
    if (!f.startsEnabled) {
      out.push({
        rule: "off",
        effect: "blocks",
        text: "This chat has never been set up, and chats of its kind start switched off. Turn it on first if you mean to.",
      });
    }
    return out;
  }
  if (!prefs.enabled) {
    out.push({
      rule: "off",
      effect: "blocks",
      text: `This chat is switched off${prefs.disabledReason ? ` (${prefs.disabledReason})` : ""}. Forcing does not override that: turn it on first if you mean to.`,
    });
  }
  if (prefs.activeHours.length === 0) {
    out.push({
      rule: "no_hours",
      effect: "blocks",
      text: "This chat has no allowed hours, so nothing can be sent. Set hours first.",
    });
  } else if (!checkActiveHours(prefs, nowMs).ok) {
    const opens = nextActiveStartMs(prefs, nowMs);
    out.push({
      rule: "outside_hours",
      effect: "waits",
      text: `It is outside this chat's allowed hours. The brief is prepared now and the message goes out when they open${opens ? ` (${whenText(opens, prefs.timezone)})` : ""}.`,
    });
  }
  const queued = f.queued[0];
  if (queued) {
    out.push({
      rule: "queued",
      effect: "replaces",
      text: `A message is already queued for ${whenText(queued.nextFireMs, prefs.timezone)}. This one takes its place.`,
    });
  }
  const last = f.fires.find((x) => isContact(x, nowMs));
  if (last && !checkOutstandingFire(f.fires, f.lastInboundMs, nowMs).ok) {
    out.push({
      rule: "waiting_reply",
      effect: "overridden",
      text: `They have not answered the last proactive message (${agoText(nowMs - last.firedAtMs)} ago). This one goes out anyway.`,
    });
  } else if (last && nowMs - last.firedAtMs < SPACING_MS) {
    out.push({
      rule: "spacing",
      effect: "overridden",
      text: `The last proactive message reached them ${agoText(nowMs - last.firedAtMs)} ago. The 48-hour spacing rule is skipped for this one.`,
    });
  }
  const cap = effectiveWeeklyCap(prefs, f.config);
  const used = weeklyUsed(f.fires, nowMs);
  if (used >= cap) {
    out.push({
      rule: "weekly_cap",
      effect: "overridden",
      text: `This chat is at its weekly limit (${used} of ${cap}). The limit is skipped for this one.`,
    });
  }
  if (snoozeActive(prefs, f.lastInboundMs, nowMs)) {
    out.push({
      rule: "snoozed",
      effect: "overridden",
      text: "The ghost had decided to leave this chat alone for now. It is asked anyway.",
    });
  }
  return out;
}

/** Counts for the overview's last-7-days strip. */
export function emptyWeek(): BnWeek {
  return {
    looks: 0,
    screenedOut: 0,
    ghostNo: 0,
    ruleHeld: 0,
    errors: 0,
    decidedToAct: 0,
    forced: 0,
    notSent: 0,
    sent: 0,
    keptQuiet: 0,
    failed: 0,
    replied: 0,
    reacted: 0,
    ignored: 0,
    pushedBack: 0,
    awaiting: 0,
  };
}

/** Add one chat's decisions since `sinceMs` to the week's counts. */
export function countDecisions(week: BnWeek, decisions: StoredDecision[], sinceMs: number): void {
  for (const d of decisions) {
    if (d.tickAtMs < sinceMs) continue;
    const kind = decisionKind(d);
    if (kind === "note") {
      if (d.note === "fire-dropped" || d.note === "enqueue-failed") week.notSent++;
      continue;
    }
    if (kind === "rule") {
      week.ruleHeld++;
      continue;
    }
    week.looks++;
    if (kind === "act") {
      week.decidedToAct++;
      if (d.forced) week.forced++;
    } else if (kind === "prescreen_no") week.screenedOut++;
    else if (kind === "error") week.errors++;
    else week.ghostNo++;
  }
}

/** Add fires since `sinceMs` to the week's counts. */
export function countFires(
  week: BnWeek,
  fires: FireRecord[],
  sinceMs: number,
  nowMs: number,
): void {
  for (const f of fires) {
    if (f.firedAtMs < sinceMs) continue;
    const result = fireResult(f, nowMs);
    if (result === "kept_quiet") week.keptQuiet++;
    else if (result === "failed" || result === "interrupted") week.failed++;
    else if (result === "sent") {
      week.sent++;
      if (f.outcome === "engaged") week.replied++;
      else if (f.outcome === "reacted") week.reacted++;
      else if (f.outcome === "ignored") week.ignored++;
      else if (f.outcome === "pushed_back") week.pushedBack++;
      else week.awaiting++;
    }
  }
}

function agoText(ms: number): string {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)} h`;
  return `${Math.round(ms / DAY)} days`;
}

/** A time in the chat's own zone, as a person would say it. */
export function whenText(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}
