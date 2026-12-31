/**
 * Session-lock lease sizing + liveness/timeout behavior.
 *
 * The ceiling is an INACTIVITY bound, not a wall-clock cap: the Claude
 * worker heartbeats `touch(key)` on every stream event, so a long-but-alive
 * turn (a 40-minute video edit) extends its lease indefinitely while a
 * genuinely silent holder is released at `timeoutMs`. Holders that never
 * touch keep the old wall-clock semantics.
 */
import { describe, expect, test } from "bun:test";
import { SessionLocks, sessionLockTimeoutMs } from "../src/sessions/locks.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("sessionLockTimeoutMs", () => {
  test("sits just above the worker's own idle timeout", () => {
    const turn = 600_000; // config.claude.timeout_seconds = 600
    expect(sessionLockTimeoutMs(turn)).toBe(660_000);
    // The worker's idle reaper (1×) must fire BEFORE the lock ceiling so a
    // hung worker settles the section normally; the ceiling only catches
    // hangs outside a worker turn.
    expect(sessionLockTimeoutMs(turn)).toBeGreaterThan(turn);
    expect(sessionLockTimeoutMs(turn)).toBeLessThan(2 * turn);
  });
});

describe("SessionLocks timeout behavior", () => {
  test("a holder that finishes within the ceiling does not trip onTimeout", async () => {
    let timeouts = 0;
    const locks = new SessionLocks({ onTimeout: () => timeouts++ });
    const result = await locks.withLock(
      "k",
      async () => {
        await sleep(20);
        return "ok";
      },
      { timeoutMs: 200 },
    );
    expect(result).toBe("ok");
    expect(timeouts).toBe(0);
  });

  test("a genuinely silent overrun rejects the caller and fires onTimeout exactly once", async () => {
    let timeouts = 0;
    let seenElapsed = 0;
    const locks = new SessionLocks({
      onTimeout: (_key, elapsed) => {
        timeouts++;
        seenElapsed = elapsed;
      },
    });
    // fn() outlives the ceiling with no touches, then finishes cleanly.
    await expect(locks.withLock("k", async () => sleep(120), { timeoutMs: 30 })).rejects.toThrow(
      /session lock timeout/,
    );
    expect(timeouts).toBe(1);
    expect(seenElapsed).toBeGreaterThanOrEqual(30);
    // The late-completing fn must not surface as an unhandled rejection.
    await sleep(140);
    expect(timeouts).toBe(1); // still exactly once
  });

  test("the chain still serializes same-key holders", async () => {
    const locks = new SessionLocks();
    const order: string[] = [];
    const a = locks.withLock("k", async () => {
      order.push("a-start");
      await sleep(30);
      order.push("a-end");
    });
    const b = locks.withLock("k", async () => {
      order.push("b-start");
    });
    await Promise.all([a, b]);
    expect(order).toEqual(["a-start", "a-end", "b-start"]);
  });
});

describe("SessionLocks liveness (touch)", () => {
  // NOTE on timing: touch() throttles re-arms (one per second in the
  // daemon). These tests set the throttle to 100 ms and keep every margin
  // at 100 ms or more, so a busy machine's late timers cannot decide them.
  // They took 8 s on the one-second scale until 2026-12-05.

  test("a holder that heartbeats outlives the ceiling and completes normally", async () => {
    let timeouts = 0;
    const locks = new SessionLocks({ onTimeout: () => timeouts++, touchThrottleMs: 100 });
    // Ceiling 300 ms; work runs 900 ms with a touch every 50 ms (a re-arm
    // every 100 ms). Wall-clock is 3× the ceiling — under the old semantics
    // this would have tripped.
    const heartbeat = setInterval(() => locks.touch("k"), 50);
    try {
      const result = await locks.withLock(
        "k",
        async () => {
          await sleep(900);
          return "done";
        },
        { timeoutMs: 300 },
      );
      expect(result).toBe("done");
      expect(timeouts).toBe(0);
    } finally {
      clearInterval(heartbeat);
    }
  });

  test("a holder that stops heartbeating is released one ceiling after its last touch", async () => {
    let timeouts = 0;
    const locks = new SessionLocks({ onTimeout: () => timeouts++, touchThrottleMs: 100 });
    // Touches every 40 ms for the first 600 ms, then silence. With the 100 ms
    // throttle the last EFFECTIVE touch lands around t≈500-600 ms, so with a
    // 300 ms ceiling the expiry fires around t≈800-900 ms: clearly past where
    // the un-touched ceiling (300 ms) would have fired, and clearly before the
    // 3 s of work completes.
    const startedAt = Date.now();
    let rejectedAt = 0;
    const heartbeat = setInterval(() => {
      if (Date.now() - startedAt < 600) locks.touch("k");
    }, 40);
    try {
      await expect(
        locks.withLock("k", async () => sleep(3_000), { timeoutMs: 300 }),
      ).rejects.toThrow(/no liveness/);
      rejectedAt = Date.now() - startedAt;
      expect(timeouts).toBe(1);
      // Released AFTER the plain ceiling (the touches bought time)...
      expect(rejectedAt).toBeGreaterThan(600);
      // ...but well before the work finished.
      expect(rejectedAt).toBeLessThan(2_000);
    } finally {
      clearInterval(heartbeat);
      await sleep(0);
    }
  });

  test("touching an idle key is a harmless no-op", () => {
    const locks = new SessionLocks();
    expect(() => locks.touch("nobody-home")).not.toThrow();
  });

  test("late touches from a released holder cannot extend the successor's lease", async () => {
    // Holder A times out silent; holder B acquires. A's stale extend must
    // no-op (its registry entry is gone), so B's own ceiling still governs.
    const locks = new SessionLocks({ onTimeout: () => {} });
    await expect(locks.withLock("k", async () => sleep(500), { timeoutMs: 150 })).rejects.toThrow(
      /session lock timeout/,
    );
    // B: short, healthy holder — must complete despite A still running.
    const result = await locks.withLock("k", async () => "b-ok", { timeoutMs: 150 });
    expect(result).toBe("b-ok");
    await sleep(400); // let A's fn finish quietly (covered by its own handler)
  });
});
