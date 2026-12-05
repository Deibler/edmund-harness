/**
 * A session that needed the browser keeps it on its next spawns for a day,
 * so an evicted worker's successor does not start without it and recycle
 * on the next link (65 such recycles 10-20 to 10-29; 37 in sessions that
 * had needed the browser within the previous day).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepBrowserChoicesIn, stickyBrowser } from "../src/claude/runner.ts";

describe("stickyBrowser", () => {
  test("keeps the browser for a day after the session needed it", () => {
    const t0 = 1_800_000_000_000;
    const key = "imessage:dm:+15550100081";
    expect(stickyBrowser(key, false, t0)).toBe(false);
    expect(stickyBrowser(key, true, t0)).toBe(true);
    expect(stickyBrowser(key, false, t0 + 60 * 60_000)).toBe(true);
    expect(stickyBrowser(key, false, t0 + 25 * 60 * 60_000)).toBe(false);
    expect(stickyBrowser("imessage:dm:+15550100082", false, t0)).toBe(false);
  });
});

describe("the choice outlives a restart of the daemon", () => {
  test("a daemon that starts again keeps each session's choice for the rest of its day", () => {
    const dir = mkdtempSync(join(tmpdir(), "sticky-browser-"));
    try {
      const file = join(dir, "state", "browser-sticky.json");
      const t0 = 1_800_000_000_000;
      const key = "imessage:dm:+15550100083";
      keepBrowserChoicesIn(file, t0);
      expect(stickyBrowser(key, true, t0)).toBe(true);
      // Used again and again for two days, a turn every half hour.
      for (let t = t0; t < t0 + 48 * 60 * 60_000; t += 30 * 60_000) stickyBrowser(key, true, t);
      const last = t0 + 48 * 60 * 60_000 - 30 * 60_000;

      // The daemon restarts: memory is gone, the file is read.
      keepBrowserChoicesIn(file, last + 10 * 60_000);
      expect(stickyBrowser(key, false, last + 10 * 60_000)).toBe(true);
      expect(stickyBrowser("imessage:dm:+15550100084", false, last)).toBe(false);

      // And past its day it lapses, as in memory.
      keepBrowserChoicesIn(file, last + 25 * 60 * 60_000);
      expect(stickyBrowser(key, false, last + 25 * 60 * 60_000)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
