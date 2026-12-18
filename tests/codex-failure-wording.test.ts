import { describe, expect, test } from "bun:test";
import {
  OperatorAlert,
  isAuthFailure,
  isOperatorActionable,
  isRetryable,
  isUsageLimit,
} from "../src/alerts/operator-alert.ts";
import { classifyError } from "../src/model/failure-class.ts";
import { retryPlan } from "../src/scheduler/fire.ts";

// What the Codex CLI says when the whole provider is down for this account.
// The first two were read from the 0.179 binary on 2026-12-18 and have not
// been seen in a log; "unexpected argument" was produced by `exec resume`.
// Each has none of the words the Claude rows look for, which is how three
// Claude login outages went unalerted (tests/auth-outage.test.ts).
const USAGE_LIMIT =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 25th, 2026 1:20 PM.";
const LOGIN_LOST = [
  "Your access token could not be refreshed. Please log out and sign in again.",
  "Your authentication session could not be refreshed automatically. Please log out and sign in again.",
];

describe("a spent Codex allowance", () => {
  test("alerts the operator and is retried", () => {
    expect(isUsageLimit(USAGE_LIMIT)).toBe(true);
    expect(isOperatorActionable(USAGE_LIMIT)).toBe(true);
    expect(isRetryable(USAGE_LIMIT)).toBe(true);
  });

  test("gets the long retry plan of an outage, not fifteen minutes", () => {
    const ordinary = retryPlan(1, "idle timeout after 800000ms (no stream activity)");
    const limit = retryPlan(4, USAGE_LIMIT);
    expect(limit.max).toBeGreaterThan(ordinary.max);
    expect(limit.delayMs).toBeGreaterThan(ordinary.delayMs);
  });

  test("an ordinary rate limit is not one", () => {
    expect(isUsageLimit("429 rate limit exceeded, retry in 2s")).toBe(false);
  });
});

describe("a lost Codex login", () => {
  test.each(LOGIN_LOST)("%p is an auth outage", (error) => {
    expect(isAuthFailure(error)).toBe(true);
    expect(isOperatorActionable(error)).toBe(true);
    expect(isRetryable(error)).toBe(true);
    expect(classifyError(error)).toBe("auth_expired");
  });
});

describe("the alert names the CLI whose login was lost", () => {
  function alertBody(error: string): string {
    const alert = new OperatorAlert({ operatorHandle: "", minIntervalMinutes: 0 });
    return (alert as unknown as { formatBody: (p: object) => string }).formatBody({
      category: "model runner error",
      error,
    });
  }

  test("Codex's wording says codex login", () => {
    expect(alertBody(LOGIN_LOST[0]!)).toContain("codex login");
  });

  test("Claude's wording, which shares 'could not be refreshed', still says /login", () => {
    const body = alertBody(
      "Failed to authenticate: OAuth session expired and could not be refreshed",
    );
    expect(body).toContain("/login");
    expect(body).not.toContain("codex login");
  });

  test("a spent allowance says how to keep answering", () => {
    expect(alertBody(USAGE_LIMIT)).toContain("[claude] model");
  });
});

describe("a Codex process that ends without a result", () => {
  test.each([
    "codex exited without turn.completed event",
    "codex exited without turn.completed event (last stream notice: Reconnecting... 2/5)",
    "codex exit 1: no stderr",
  ])("%p is retried, as the same ending from Claude is", (error) => {
    expect(isRetryable(error)).toBe(true);
  });

  test("a flag the CLI no longer takes reaches the operator", () => {
    expect(isOperatorActionable("codex exit 2: error: unexpected argument '--sandbox' found")).toBe(
      true,
    );
  });

  test("a turn the user interrupted is not retried", () => {
    expect(isRetryable("turn interrupted: superseded by user")).toBe(false);
  });
});
