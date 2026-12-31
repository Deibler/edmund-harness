/**
 * The main thread's stall monitor: a timer that fires late was stopped for
 * that long. Driven here with its own clock.
 */
import { describe, expect, test } from "bun:test";
import { LoopLagMonitor, type LoopWindow, describeWindow } from "../src/boot/loop-lag.ts";

function monitor(onCall = false) {
  let now = 0;
  const stalls: { ms: number; onCall: boolean }[] = [];
  const lag = new LoopLagMonitor({
    intervalMs: 100,
    thresholdMs: 500,
    idleThresholdMs: 5_000,
    onCall: () => onCall,
    report: (stall) => stalls.push(stall),
    now: () => now,
  });
  lag.start();
  lag.stop(); // the clock below stands in for the timer
  return {
    lag,
    stalls,
    /** The timer fires `ms` after it last did. */
    fireAfter: (ms: number) => {
      now += ms;
      lag.beat();
    },
  };
}

describe("loop lag monitor", () => {
  test("says nothing while the timer fires on time", () => {
    const m = monitor();
    for (let i = 0; i < 50; i++) m.fireAfter(100 + (i % 3) * 40);
    expect(m.stalls).toEqual([]);
  });

  test("reports a stall with how long the thread was stopped", () => {
    const m = monitor();
    m.fireAfter(100);
    m.fireAfter(22_217); // the 2026-11-07 call: one query, 22 s
    m.fireAfter(100);
    expect(m.stalls).toEqual([{ ms: 22_117, onCall: false }]);
  });

  test("during a call, a second is reported, and that a call was live through it", () => {
    const m = monitor(true);
    m.fireAfter(100);
    m.fireAfter(1_100);
    expect(m.stalls).toEqual([{ ms: 1_000, onCall: true }]);
  });

  test("with no call up, the indexer's second or two a minute is not", () => {
    const m = monitor(false);
    m.fireAfter(100);
    m.fireAfter(2_200);
    m.fireAfter(100);
    expect(m.stalls).toEqual([]);
  });
});

describe("how busy the thread was over a window", () => {
  function windowed() {
    let now = 0;
    const windows: LoopWindow[] = [];
    const lag = new LoopLagMonitor({
      intervalMs: 100,
      windowMs: 600_000,
      onCall: () => false,
      report: () => {},
      onWindow: (w) => windows.push(w),
      now: () => now,
    });
    lag.start();
    lag.stop();
    return {
      lag,
      windows,
      fireAfter: (ms: number) => {
        now += ms;
        lag.beat();
      },
    };
  }

  test("an 8% steady loss, every stop under the stall threshold, is reported and warned", () => {
    // The FaceTime loop: a 650 ms synchronous quit every 8 s.
    const m = windowed();
    for (let t = 0; t < 600_000; ) {
      for (let i = 0; i < 74; i++, t += 100) m.fireAfter(100);
      m.fireAfter(750);
      m.lag.noteSyncSpawn("/usr/bin/osascript", 650);
      t += 750;
    }
    expect(m.windows).toHaveLength(1);
    const [w] = m.windows;
    expect(w!.share).toBeGreaterThan(0.07);
    expect(w!.share).toBeLessThan(0.09);
    expect(w!.maxMs).toBe(650);
    expect(w!.spawns[0]?.command).toBe("osascript");
    const line = describeWindow(w!);
    expect(line.warn).toBe(true);
    expect(line.text).toContain("sync_spawns=osascript:");
  });

  test("the longest hold says when it was", () => {
    const m = windowed();
    const before = Date.now();
    m.fireAfter(900);
    const after = Date.now();
    m.fireAfter(300);
    for (let t = 0; t < 600_000; t += 100) m.fireAfter(100);
    const [w] = m.windows;
    expect(w!.maxMs).toBe(800);
    expect(w!.maxAtMs).toBeGreaterThanOrEqual(before);
    expect(w!.maxAtMs).toBeLessThanOrEqual(after);
    const at = new Date(w!.maxAtMs).toISOString().slice(11, 23);
    expect(describeWindow(w!).text).toContain(`max_ms=800 max_at=${at}Z window_s=`);
  });

  test("a quiet thread with ordinary timer jitter reads as idle", () => {
    const m = windowed();
    for (let t = 0; t <= 600_000; t += 103) m.fireAfter(103);
    expect(m.windows).toHaveLength(1);
    expect(m.windows[0]!.busyMs).toBe(0);
    expect(describeWindow(m.windows[0]!).warn).toBe(false);
  });

  test("each window starts from nothing", () => {
    const m = windowed();
    m.fireAfter(2_100);
    m.lag.noteSyncSpawn("sips", 150);
    for (let t = 0; t < 1_200_000; t += 100) m.fireAfter(100);
    expect(m.windows).toHaveLength(2);
    expect(m.windows[1]!.busyMs).toBe(0);
    expect(m.windows[1]!.spawns).toEqual([]);
  });
});
