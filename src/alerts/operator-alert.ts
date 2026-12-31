import { sendMessage } from "../imessage/send.ts";
import type { AlertStore } from "./store.ts";

/**
 * Deliver error alerts directly to the operator via iMessage, bypassing
 * Claude entirely. Used when the thing breaking IS Claude (auth expired,
 * persistent runner failures, quota exhaustion) — a normal outbound would
 * just error again.
 *
 * Rate-limited by error signature: if auth is dead, we'd otherwise spam the
 * operator every 30s as inbound messages pile up. One alert per signature per
 * configured window is plenty to raise awareness without drowning them. The
 * last send is read back from the alert store after a restart, and a
 * signature is claimed before its send is awaited: kept only in memory and
 * set after the send, the window reset at every one of 30 boots in five days
 * and let ten identical alerts out within 256 ms (2026-11-28).
 *
 * Signature = category prefix (e.g. "claude-inbound", "cron-fire") + first
 * ~120 chars of the error. Different error shapes alert independently,
 * same error stays quiet.
 */
/** Hard cap on the dedup map. A pathological error generator (stack
 *  traces with embedded timestamps, varying memory addresses) could
 *  otherwise grow this without bound over weeks of uptime. */
const MAX_SIGNATURES = 1000;

type AlertParams = {
  category: string;
  error: string;
  context?: Record<string, string | number>;
  /** The window for this alert, when it is not the configured one: a
   *  standing condition is worth saying once a day, not every half hour. */
  everyMs?: number;
};

export class OperatorAlert {
  private lastSentAt = new Map<string, number>();
  private handle: string;
  private minIntervalMs: number;
  private store: AlertStore | null;
  private send: typeof sendMessage;

  constructor(params: {
    operatorHandle: string;
    minIntervalMinutes: number;
    store?: AlertStore | null;
    /** Test seam: the iMessage send. */
    send?: typeof sendMessage;
  }) {
    this.handle = params.operatorHandle.trim();
    this.minIntervalMs = params.minIntervalMinutes * 60_000;
    this.store = params.store ?? null;
    this.send = params.send ?? sendMessage;
  }

  enabled(): boolean {
    return this.handle.length > 0;
  }

  /**
   * Send an alert if we haven't already sent this signature recently.
   * Returns true if we actually sent one. Never throws: nobody waits for an
   * alert, and one about a failing database reads that database.
   */
  async notify(params: AlertParams): Promise<boolean> {
    try {
      return await this.tell(params);
    } catch (err) {
      console.error(`[alert] could not be sent: ${params.category}: ${params.error}`, err);
      return false;
    }
  }

  private async tell(params: AlertParams): Promise<boolean> {
    if (!this.enabled()) return false;
    const sig = this.signature(params.category, params.error);
    const now = Date.now();
    if (now - this.lastSent(sig) < (params.everyMs ?? this.minIntervalMs)) return false;
    const release = this.claim(sig, now);

    // Persistent per-category mute (set from dashboard). Suppresses
    // delivery but still records the attempt so operators can see what
    // would have fired.
    const muted = this.store?.isMuted(params.category, now) ?? false;

    const body = this.formatBody(params);
    const res = muted
      ? { ok: false as const, error: "muted" }
      : await this.send({ to: this.handle, isGroup: false, text: body });
    if (this.store) {
      this.store.record({
        category: params.category,
        signature: sig,
        text: body,
        context: params.context ? JSON.stringify(params.context) : null,
        delivered: res.ok,
      });
    }
    if (res.ok) {
      console.log(`[alert] sent to ${this.handle} category=${params.category}`);
      return true;
    }
    release();
    // If the alert itself failed to send (Messages.app down, imsg broken),
    // logging is all we've got — don't recurse into another alert attempt.
    // A mute lands here too, and is recorded on every attempt as before.
    if (!muted) console.error(`[alert] failed to deliver: ${res.error}`);
    return false;
  }

  /** When this signature last reached the operator: memory first, then the store. */
  private lastSent(sig: string): number {
    const known = this.lastSentAt.get(sig);
    if (known !== undefined) return known;
    const stored = this.store?.lastDeliveredAt(sig) ?? 0;
    if (stored > 0) this.remember(sig, stored);
    return stored;
  }

  /** Mark a signature sent before its send is awaited, so a second call in
   *  the meantime stays quiet. Returns the undo, for a send that failed. */
  private claim(sig: string, now: number): () => void {
    const previous = this.lastSentAt.get(sig);
    this.remember(sig, now);
    return () => {
      if (previous === undefined) this.lastSentAt.delete(sig);
      else this.lastSentAt.set(sig, previous);
    };
  }

  /** Map insertion order is age; at the cap the oldest entry goes first. */
  private remember(sig: string, at: number): void {
    this.lastSentAt.delete(sig);
    if (this.lastSentAt.size >= MAX_SIGNATURES) {
      const oldest = this.lastSentAt.keys().next().value;
      if (oldest !== undefined) this.lastSentAt.delete(oldest);
    }
    this.lastSentAt.set(sig, at);
  }

  /**
   * Send a message that is already written, such as a security alert that
   * says what happened, what was done and how to answer. Deduplicated by
   * `signature` and recorded like any other alert, but not reshaped: the
   * 400-character cut and the "auto-alert" footer of `notify` would take the
   * reply instructions off the end.
   */
  async sendText(params: { category: string; signature: string; text: string }): Promise<boolean> {
    if (!this.enabled()) return false;
    const sig = `${params.category}::${params.signature}`;
    const now = Date.now();
    if (now - this.lastSent(sig) < this.minIntervalMs) return false;
    const release = this.claim(sig, now);
    const muted = this.store?.isMuted(params.category, now) ?? false;
    const res = muted
      ? { ok: false as const, error: "muted" }
      : await this.send({ to: this.handle, isGroup: false, text: params.text });
    this.store?.record({
      category: params.category,
      signature: sig,
      text: params.text,
      context: null,
      delivered: res.ok,
    });
    if (!res.ok) {
      release();
      if (!muted) console.error(`[alert] failed to deliver: ${res.error}`);
      return false;
    }
    console.log(`[alert] sent to ${this.handle} category=${params.category}`);
    return true;
  }

  private signature(category: string, error: string): string {
    return `${category}::${error.trim().slice(0, 120)}`;
  }

  private formatBody(params: {
    category: string;
    error: string;
    context?: Record<string, string | number>;
  }): string {
    const lines = [`⚠️ edmund-harness: ${params.category}`];
    if (params.context) {
      for (const [k, v] of Object.entries(params.context)) lines.push(`${k}: ${v}`);
    }
    // Keep errors short enough to fit in one iMessage bubble; full detail is
    // in daemon.log if the operator needs it.
    const err = params.error.replace(/\s+/g, " ").trim();
    lines.push("", err.length > 400 ? `${err.slice(0, 400)}…` : err);
    if (isUsageLimit(params.error)) {
      lines.push(
        "",
        "Every conversation on this model is down until the limit resets or credits are added. To answer people meanwhile, set [claude] model to another model. Scheduled jobs keep retrying for about 8 hours.",
      );
    } else if (isAuthFailure(params.error)) {
      lines.push(
        "",
        /sign in again/i.test(params.error)
          ? "Every conversation is down until the login is fixed: run `codex login` in Terminal. Scheduled jobs keep retrying for about 8 hours."
          : "Every conversation is down until the login is fixed: run `claude` in Terminal and /login. Scheduled jobs keep retrying for about 8 hours.",
      );
    }
    lines.push("", "(auto-alert, daemon.log has full detail)");
    return lines.join("\n");
  }
}

/**
 * The CLI's login is gone: every turn for everyone fails the same way until
 * a human logs in again. The CLI's wording changed under the matcher below
 * ("Failed to authenticate: OAuth session expired and could not be
 * refreshed" contains neither "authentication" nor "401"), so the three
 * outages it caused (2026-08-25, 09-23 and 10-23, 206 failed calls) raised
 * no alert and their scheduled jobs gave up after 15 minutes of retries.
 */
export function isAuthFailure(error: string): boolean {
  // The last is the Codex CLI's: "Your access token could not be refreshed.
  // Please log out and sign in again." and "Your authentication session could
  // not be refreshed automatically. Please log out and sign in again." (read
  // from the 0.179 binary on 2026-12-18, not yet seen in a log). The first
  // has none of the words the Claude rows look for, which is the shape that
  // hid three outages. "could not be refreshed" is in Claude's wording too,
  // so it cannot tell the two apart; "sign in again" is only Codex's.
  return /failed to authenticate|oauth[^.\n]{0,40}expired|login expired|please run \/login|not logged in|authentication_error|invalid (?:api key|authentication credentials)|sign in again/i.test(
    error,
  );
}

/**
 * The account's allowance for the model is spent: "You've hit your usage
 * limit. … or try again at <time>." (the Codex CLI's wording, read from the
 * 0.179 binary on 2026-12-18, not yet seen in a log). Like a lost login, every
 * turn for everyone fails the same way until something outside the harness
 * changes, here for up to a week. It has none of the words the rows below
 * look for, so before this it raised no alert and was not retried.
 */
export function isUsageLimit(error: string): boolean {
  return /hit your usage limit/i.test(error);
}

/**
 * Classify a runner error to decide if it's operator-actionable.
 * Auth failures, persistent quota issues, and process-spawn failures need
 * human attention; per-turn timeouts on a single YouTube summary don't.
 */
export function isOperatorActionable(error: string): boolean {
  if (isAuthFailure(error) || isUsageLimit(error)) return true;
  const e = error.toLowerCase();
  return (
    e.includes("401") ||
    e.includes("403") ||
    e.includes("authentication") ||
    e.includes("unauthorized") ||
    e.includes("forbidden") ||
    e.includes("invalid authentication") ||
    e.includes("quota") ||
    e.includes("billing") ||
    e.includes("exceeded your") ||
    // Claude Code subscription/limit strings — observed verbatim in
    // production; none contain "quota"/"exceeded your", so they were
    // silent before these rows.
    e.includes("session limit") ||
    e.includes("out of extra usage") ||
    e.includes("subscription access") ||
    e.includes("enoent") || // missing binary / path
    e.includes("executable not found") ||
    e.includes("eacces") ||
    e.includes("not allowed") ||
    // A CLI update renamed or dropped a flag the harness passes: every spawn
    // fails the same way until the harness is changed to match.
    // "unexpected argument" is how the Codex CLI says it: `exec resume`
    // answered `--sandbox` that way (0.179, 2026-12-18).
    /unknown option|unrecognized option|unknown argument|unexpected argument/.test(e)
  );
}

/**
 * Broader classifier: should we retry this error?
 *
 * Superset of isOperatorActionable — auth/quota/binary errors get retried
 * (they clear themselves once the user fixes things, and a retry is how
 * that recovery lands a reply to the user). Also covers timeouts and
 * transient network/process errors, which frequently succeed on a second
 * attempt.
 *
 * Non-retryable: validation errors, prompt-too-long, model-specific
 * rejections — no amount of retrying fixes those.
 */
export function isRetryable(error: string): boolean {
  if (isOperatorActionable(error)) return true;
  const e = error.toLowerCase();
  return (
    e.includes("timeout") ||
    e.includes("timed out") ||
    e.includes("econnreset") ||
    e.includes("econnrefused") ||
    e.includes("etimedout") ||
    e.includes("socket hang up") ||
    e.includes("network error") ||
    e.includes("fetch failed") ||
    // A failed name lookup: the network or its DNS was down. Three fires on
    // 2026-11-13 failed this way and were never retried; one was a finished
    // sub-agent's result that was never read.
    e.includes("enotfound") ||
    e.includes("eai_again") ||
    e.includes("reach the api server") || // either apostrophe in "can't"
    e.includes("claude exited without result") ||
    /claude exit [1-9]/.test(e) ||
    // The same two endings from the Codex runner (src/codex/runner.ts).
    e.includes("codex exited without turn.completed") ||
    /codex exit [1-9]/.test(e) ||
    // A turn is mid-flight on this session's worker — inherently transient.
    // Without this, a bg-job-done wake-up that collides with a running turn
    // is dropped forever (four generated-image notices were lost this way
    // when a lock timeout let cron fires race a still-running turn).
    e.includes("worker busy") ||
    e.includes("overloaded") ||
    e.includes("503") ||
    e.includes("502") ||
    e.includes("504") ||
    e.includes("529")
  );
}
