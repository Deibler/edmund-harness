/**
 * The background runner exits the moment its job is done. Indexing the
 * generated file for recall was started and not waited for, so it died with
 * the process: one index line for 108 finished image jobs by 2026-12-05. The
 * runner now waits for it, with a bound, after the wake-up has gone out.
 */
import { describe, expect, test } from "bun:test";
import { settleIndexing, trackIndexing } from "../src/background/registry.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const after = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

describe("waiting for recall indexing before the runner exits", () => {
  test("waits for indexing still in flight", async () => {
    let indexed = false;
    trackIndexing(
      after(40).then(() => {
        indexed = true;
      }),
    );
    await settleIndexing(2_000);
    expect(indexed).toBe(true);
  });

  test("gives up at the bound when indexing never finishes", async () => {
    trackIndexing(new Promise(() => {}));
    const started = Date.now();
    await settleIndexing(60);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a failed index does not stop the runner", async () => {
    trackIndexing(Promise.reject(new Error("embed failed")));
    await settleIndexing(500);
  });
});
