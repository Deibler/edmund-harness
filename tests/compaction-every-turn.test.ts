/**
 * Every turn of a conversation ends by asking whether it has grown too large
 * (src/channels/compaction.ts).
 *
 * Only a person's message used to. From 2026-12-25 to 29, 181 scheduled turns
 * ended past the threshold with nothing done, and 107 of the 150 compactions
 * the CLI then made in the middle of a reply were in scheduled turns.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import {
  type CompactionDeps,
  compactionWanted,
  startIfWanted,
} from "../src/channels/compaction.ts";
import { cliCompactWindow, compactNowOrQuiet, compactTrigger } from "../src/claude/auto-compact.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { type ModelRunResult, noteContextFloor, type runModel } from "../src/model/runner.ts";
import { fireJob } from "../src/scheduler/fire.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";

const REPO = join(import.meta.dir, "..");
const root = mkdtempSync(join(tmpdir(), "compaction-every-turn-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550108021";
let n = 0;
let dataDir: string;
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
});
const configFor = () =>
  ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
    claude: { auto_compact: { enabled: true, threshold_tokens: 200_000 } },
  });
const finished = (contextTokens: number, over: Partial<ModelRunResult> = {}): ModelRunResult =>
  ({
    ok: true,
    backend: "claude",
    reply: "",
    claudeSessionId: "s",
    contextTokens,
    ...over,
  }) as ModelRunResult;

/** Locks that count the sections asked for: a turn's, and a compaction's own. */
function countingLocks() {
  const locks = new SessionLocks();
  const sections: string[] = [];
  const real = locks.withLock.bind(locks);
  locks.withLock = ((key: string, ...rest: unknown[]) => {
    sections.push(key);
    return (real as (...a: unknown[]) => Promise<unknown>)(key, ...rest);
  }) as typeof locks.withLock;
  return { locks, sections };
}

describe("what a finished turn asks for", () => {
  test("nothing under the threshold, and a compaction over it, whatever began the turn", () => {
    const deps = { config: configFor(), state: new StateStore(dataDir) };
    expect(compactionWanted(KEY, finished(199_000), deps)).toBeNull();
    expect(compactionWanted(KEY, finished(201_000), deps)).toEqual({
      context: 201_000,
      trigger: 200_000,
    });
    expect(compactionWanted(KEY, finished(900_000, { backend: "codex" }), deps)).toBeNull();
    expect(
      compactionWanted(KEY, { ok: false, error: "x", backend: "claude" } as ModelRunResult, deps),
    ).toBeNull();
  });

  test("a compaction takes a section of the lock of its own, behind the turn", async () => {
    const { locks, sections } = countingLocks();
    const deps: CompactionDeps = {
      config: configFor(),
      state: new StateStore(dataDir),
      locks,
      queuedCount: () => 0,
    };
    startIfWanted(KEY, null, deps);
    expect(sections).toEqual([]);
    startIfWanted(KEY, { context: 260_000, trigger: 200_000 }, deps);
    expect(sections).toEqual([KEY]);
  });
});

describe("a scheduled turn", () => {
  async function fire(contextTokens: number, over: { context?: "fresh" } = {}) {
    const crons = new CronStore(dataDir);
    const state = new StateStore(dataDir);
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: null,
      chatGuid: "any;-;+15550108021",
      isGroup: 0,
      lastInboundMs: 0,
      lastOutboundMs: 0,
    });
    const job = crons.create({
      sessionKey: KEY,
      systemEvent: "make the morning card",
      schedule: { kind: "once", atMs: Date.now() + 60_000 },
      ...over,
    });
    crons.claimFire(job, Date.now());
    const { locks, sections } = countingLocks();
    await fireJob(job, {
      config: configFor(),
      state,
      echoes: new EchoCache(),
      alert: { notify: async () => {} } as never,
      locks,
      crons,
      ghostPrefs: {} as never,
      recentThread: () => ({ participants: [], lines: [] }),
      run: (async () => finished(contextTokens)) as unknown as typeof runModel,
    });
    crons.close();
    return sections.length;
  }

  test("that ends over the size starts a compaction of its own, and one that does not, none", async () => {
    expect(await fire(260_000)).toBe(2);
    expect(await fire(90_000)).toBe(1);
  });

  test("in a session of its own never compacts the conversation it reports to", async () => {
    expect(await fire(260_000, { context: "fresh" })).toBe(1);
  });
});

describe("where a conversation starts after a compaction", () => {
  test("is measured once, by the first call since, and forgotten at the next compaction", () => {
    const state = new StateStore(dataDir);
    const config = configFor();
    const saw = (firstCallContextTokens?: number) =>
      noteContextFloor(state, KEY, { firstCallContextTokens }, config);
    // Never compacted that we know of: what it holds now is not where it starts.
    saw(150_000);
    expect(state.getContextFloor(KEY)).toBeNull();
    state.markCompacted(KEY);
    expect(state.getContextFloor(KEY)).toBeNull();
    saw(undefined);
    saw(84_000);
    saw(131_000);
    expect(state.getContextFloor(KEY)).toBe(84_000);
    state.markCompacted(KEY);
    expect(state.getContextFloor(KEY)).toBeNull();
    saw(91_000);
    expect(state.getContextFloor(KEY)).toBe(91_000);
  });

  test("gives one that starts high more room, and never so much that the CLI is first", () => {
    expect(compactTrigger(200_000, null)).toBe(200_000);
    expect(compactTrigger(200_000, 70_000)).toBe(200_000);
    expect(compactTrigger(200_000, 125_000)).toBe(225_000);
    for (const threshold of [100_000, 160_000, 200_000, 800_000]) {
      for (const floor of [20_000, 90_000, 188_000, 400_000]) {
        const trigger = compactTrigger(threshold, floor);
        expect(trigger).toBeGreaterThanOrEqual(threshold);
        const cliAt = cliCompactWindow(threshold) - 33_000;
        if (trigger > threshold) expect(compactNowOrQuiet(cliAt, trigger)).toBe("now");
      }
    }
  });
});

describe("no way round it", () => {
  test("whatever runs a conversation's turn also begins and ends it here", () => {
    const missing: string[] = [];
    let found = 0;
    for (const file of new Glob("src/**/*.ts").scanSync(REPO)) {
      const src = readFileSync(join(REPO, file), "utf8");
      if (!/\brunModel\b[\s\S]{0,200}?\}? from "[^"]*model\/runner\.ts"/.test(src)) continue;
      if (!/(?:\?\? |\bawait )\(?runModel\b|\brunModel\)?\(/.test(src)) continue;
      found += 1;
      for (const call of ["compactionWanted(", "startIfWanted("]) {
        if (!src.includes(call)) missing.push(`${file}: ${call}`);
      }
    }
    expect(missing).toEqual([]);
    expect(found).toBeGreaterThanOrEqual(4);
  });

  test("nothing else starts a compaction", () => {
    const callers = [...new Glob("src/**/*.ts").scanSync(REPO)].filter((file) =>
      /await compactWarmSession\(/.test(readFileSync(join(REPO, file), "utf8")),
    );
    expect(callers.sort()).toEqual(["src/channels/compaction.ts"]);
  });
});
