/**
 * One alert per signature per window, across restarts and concurrent calls.
 *
 * The window lived in memory and was set only after the send returned. It
 * reset at every restart (30 boots in five days), so a check that runs at
 * boot alerted at every boot: 31 "credits account short" texts in the ten
 * days to 2026-12-05, 11 of them in one day. And calls that overlapped all
 * passed the check before any had sent: ten identical alerts within 256 ms on
 * 2026-11-28.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorAlert } from "../src/alerts/operator-alert.ts";
import { AlertStore } from "../src/alerts/store.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

let dir = "";
const stores: AlertStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function alerter(store: AlertStore | null, sent: string[], ok = true) {
  return new OperatorAlert({
    operatorHandle: "+15550109001",
    minIntervalMinutes: 30,
    store,
    send: (async (args: { text: string }) => {
      await new Promise((r) => setTimeout(r, 20));
      if (ok) sent.push(args.text);
      return ok ? { ok: true } : { ok: false, error: "bridge down" };
    }) as never,
  });
}

function openStore(): AlertStore {
  dir ||= mkdtempSync(join(tmpdir(), "alert-dedup-"));
  const store = new AlertStore(dir);
  stores.push(store);
  return store;
}

const CALL = { category: "facetime", error: "the control helper has not connected" };

describe("an operator alert", () => {
  test("is sent once when the same alert is raised ten times at once", async () => {
    const sent: string[] = [];
    const alert = alerter(null, sent);
    const results = await Promise.all(Array.from({ length: 10 }, () => alert.notify(CALL)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  test("is not sent again by a restarted daemon inside the window", async () => {
    const before: string[] = [];
    expect(await alerter(openStore(), before).notify(CALL)).toBe(true);
    const after: string[] = [];
    expect(await alerter(openStore(), after).notify(CALL)).toBe(false);
    expect(after).toEqual([]);
  });

  test("that failed to send can be tried again", async () => {
    const sent: string[] = [];
    const store = openStore();
    expect(await alerter(store, sent, false).notify(CALL)).toBe(false);
    expect(await alerter(store, sent, true).notify(CALL)).toBe(true);
  });

  test("with its own window waits that long, however often it is raised", async () => {
    const sent: string[] = [];
    const store = openStore();
    const daily = { ...CALL, everyMs: 24 * 3_600_000 };
    expect(await alerter(store, sent).notify(daily)).toBe(true);
    expect(await alerter(store, sent).notify(daily)).toBe(false);
    expect(sent).toHaveLength(1);
  });
});
