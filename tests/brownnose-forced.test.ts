/**
 * A forced brownnose: the operator asks for a proactive message to a chat,
 * with an optional nudge, and it happens. Everything else stays the ghost's
 * ordinary work. The answer has to hold in four places, each tested here or
 * in brownnose-schedule.test.ts:
 *
 *   the ghost's decision    (runGhostTick: any ending becomes act:true)
 *   the queue               (brownnose-schedule.test.ts)
 *   the send-time rechecks  (fireTimeGates)
 *   the main model's veto   (buildProactiveEnvelope)
 *
 * What a forced one does NOT override is also held here: a chat that is
 * switched off stays untouched.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProactiveEnvelope } from "../src/channels/envelope.ts";
import { type Config, ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { fireBrownNose, fireTimeGates } from "../src/ghost/fire.ts";
import { unpromptedMessages } from "../src/ghost/landed.ts";
import { GhostPrefsStore, enrollmentDefaults } from "../src/ghost/prefs.ts";
import { BROWN_NOSE_PREFIX } from "../src/ghost/queue.ts";
import {
  NUDGE_MAX_CHARS,
  forcedDecision,
  forcedFallbackBrief,
  ghostTickTail,
  operatorRequestBlock,
  readRecentDecisions,
  recordDecisionNote,
  runGhostTick,
} from "../src/ghost/think.ts";
import { ChatDb } from "../src/imessage/db.ts";
import type { HistoryLine } from "../src/imessage/types.ts";
import type { runModelOneShot } from "../src/model/one-shot.ts";
import { AddressBook } from "../src/sessions/address-book.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const KEY = "imessage:dm:+15550100001" as SessionKey;
const SMS_KEY = "sms:dm:+15550100001" as SessionKey;
const GROUP = "imessage:group:chat000000000000000001" as SessionKey;
const H = 3_600_000;
const EVERY_DAY = (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((dow) => ({
  dow,
  start: "00:00",
  end: "23:59",
}));

let dir: string;
let prefs: GhostPrefsStore;
let chat: ReturnType<typeof emptyChatDb>;
let chatDb: ChatDb;
const contacts = new ContactBook([], new AddressBook());

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-bn-forced-"));
  prefs = new GhostPrefsStore(dir);
  chat = emptyChatDb();
  {
    // The column the real chat.db has and the ghost's prompt reads, as the
    // other ghost tests add it: the shared fixture is left as it is.
    const w = new Database(chat.path);
    w.exec("ALTER TABLE chat ADD COLUMN style INTEGER");
    w.close();
  }
  chatDb = new ChatDb(chat.path);
});
afterEach(() => {
  prefs.close();
  chatDb.close();
  chat.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/** The data dir is the test's own: the tick writes what it spent there. */
function config(over: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: { names: ["Robin"] },
    // The test's own empty chat.db: the default is the machine's real one.
    paths: { data_dir: dir, chat_db: chat.path },
    brown_nose: { enabled: true, intensity: 5, ...over },
  });
}

const enroll = (key: SessionKey, over: Record<string, unknown> = {}) =>
  prefs.upsert(key, {
    ...over,
    defaultsIfNew: {
      enabled: true,
      activeHours: EVERY_DAY,
      timezone: "America/New_York",
      weeklyCap: 2,
    },
  });

type OneShot = typeof runModelOneShot;
type Seen = { input: string; env: Record<string, string> };

/**
 * The ghost's model run, stood in for. `decide` is handed the path
 * submit_decision would write to; writing there is "the model called the
 * tool", writing nothing is "it ended without deciding".
 */
function ghostRun(
  decide: (decisionPath: string) => void,
  text = "",
): { run: OneShot; seen: Seen[] } {
  const seen: Seen[] = [];
  const run = (async (opts) => {
    const mcp = JSON.parse(opts.args[opts.args.indexOf("--mcp-config") + 1]!);
    const env = mcp.mcpServers.ghost.env as Record<string, string>;
    seen.push({ input: opts.input, env });
    decide(env.GHOST_DECISION_PATH!);
    return {
      ok: true,
      text,
      error: null,
      status: 0,
      stderr: "",
      costUsd: 0.01,
      usage: null,
      model: "test-model",
      numTurns: 1,
      durationMs: 5,
    };
  }) as OneShot;
  return { run, seen };
}

const deps = (run: OneShot, cfg = config()) => ({
  config: cfg,
  chatDb,
  contacts,
  prefs,
  runOneShot: run,
});

describe("a forced tick always ends in act:true", () => {
  test("the ghost's own brief is kept, marked forced, and sent now when asked for now", async () => {
    enroll(KEY);
    const later = Date.now() + 5 * H;
    const { run, seen } = ghostRun((path) =>
      writeFileSync(
        path,
        JSON.stringify({
          act: true,
          brief: "Ask how the trip went.",
          tags: ["follow-up"],
          fireAtMs: later,
          expiresAtMs: later + 24 * H,
          confidence: "high",
        }),
      ),
    );
    const before = Date.now();
    const dec = await runGhostTick(
      { sessionKey: KEY, trigger: "operator", forced: { nudge: "the trip", asap: true } },
      deps(run),
    );
    expect(dec.act).toBe(true);
    if (!dec.act) return;
    expect(dec.brief).toBe("Ask how the trip went.");
    expect(dec.forced).toBe(true);
    expect(dec.nudge).toBe("the trip");
    expect(dec.ghostLeftNoBrief).toBeUndefined();
    // "Right away" overrides the time the ghost picked.
    expect(dec.fireAtMs).toBeGreaterThanOrEqual(before);
    expect(dec.fireAtMs).toBeLessThan(later);
    // The model was told, and the decision tool was armed.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.input).toContain("OPERATOR_REQUEST");
    expect(seen[0]!.input).toContain("OPERATOR_NUDGE");
    expect(seen[0]!.input).toContain("the trip");
    expect(seen[0]!.env.GHOST_FORCED).toBe("asap");
  });

  test("when the ghost picks the moment, its time is kept", async () => {
    enroll(KEY);
    const later = Date.now() + 5 * H;
    const { run, seen } = ghostRun((path) =>
      writeFileSync(
        path,
        JSON.stringify({
          act: true,
          brief: "b",
          tags: [],
          fireAtMs: later,
          expiresAtMs: later + 24 * H,
          confidence: "medium",
        }),
      ),
    );
    const dec = await runGhostTick({ sessionKey: KEY, forced: {} }, deps(run));
    expect(dec.act).toBe(true);
    if (dec.act) expect(dec.fireAtMs).toBe(later);
    expect(seen[0]!.env.GHOST_FORCED).toBe("pick");
    expect(seen[0]!.input).not.toContain("OPERATOR_NUDGE");
  });

  test("a no from the ghost becomes a brief the harness writes", async () => {
    enroll(KEY);
    const { run } = ghostRun((path) =>
      writeFileSync(path, JSON.stringify({ act: false, reason: "ball is in their court" })),
    );
    const dec = await runGhostTick(
      { sessionKey: KEY, forced: { nudge: "the trip", asap: true } },
      deps(run),
    );
    expect(dec.act).toBe(true);
    if (!dec.act) return;
    expect(dec.ghostLeftNoBrief).toContain("ball is in their court");
    expect(dec.brief).toContain("the trip");
    expect(dec.brief).toContain("ball is in their court");
    expect(dec.tags).toEqual(["operator-asked"]);
    expect(dec.expiresAtMs).toBeGreaterThan(Date.now() + 23 * H);
  });

  test("so does a run that ends without deciding, and one that fails", async () => {
    enroll(KEY);
    const silent = ghostRun(() => {}, "I looked and have nothing.");
    const a = await runGhostTick({ sessionKey: KEY, forced: {} }, deps(silent.run));
    expect(a.act).toBe(true);

    const failing = (async () => ({
      ok: false,
      text: "",
      error: "spawn ETIMEDOUT",
      status: null,
      stderr: "",
      costUsd: null,
      usage: null,
      model: null,
      numTurns: null,
      durationMs: 1,
    })) as OneShot;
    const b = await runGhostTick({ sessionKey: KEY, forced: { nudge: "x" } }, deps(failing));
    expect(b.act).toBe(true);
    if (b.act) expect(b.ghostLeftNoBrief).toContain("ghost spawn failed");
  });

  test("the same no stays a no on a tick nobody forced", async () => {
    enroll(KEY);
    const { run, seen } = ghostRun((path) =>
      writeFileSync(path, JSON.stringify({ act: false, reason: "ball is in their court" })),
    );
    const dec = await runGhostTick(
      { sessionKey: KEY, bypassBudgets: true, bypassActiveHours: true },
      deps(run),
    );
    expect(dec.act).toBe(false);
    expect(seen[0]!.input).not.toContain("OPERATOR_REQUEST");
    expect(seen[0]!.env.GHOST_FORCED).toBeUndefined();
  });

  test("pacing does not stop it: over the weekly limit, mid-rest, a message unanswered", async () => {
    enroll(KEY);
    // Two delivered and unanswered in the last day, against a limit of 2.
    for (const ago of [20 * H, 2 * H]) {
      const id = prefs.recordFire({
        sessionKey: KEY,
        firedAtMs: Date.now() - ago,
        brief: "earlier",
        tags: [],
      });
      prefs.markDelivered(id);
    }
    const no = ghostRun(() => {});
    const chosen = await runGhostTick({ sessionKey: KEY }, deps(no.run));
    expect(chosen.act).toBe(false);
    expect(no.seen).toHaveLength(0); // held by a rule before any model ran

    const yes = ghostRun((path) =>
      writeFileSync(path, JSON.stringify({ act: true, brief: "b", tags: [], confidence: "low" })),
    );
    const forced = await runGhostTick({ sessionKey: KEY, forced: {} }, deps(yes.run));
    expect(forced.act).toBe(true);
    expect(yes.seen).toHaveLength(1);
  });

  test("a chat that is switched off is not forced, and no model runs", async () => {
    enroll(KEY, { enabled: false, disabledReason: "they asked" });
    const { run, seen } = ghostRun(() => {});
    const dec = await runGhostTick({ sessionKey: KEY, forced: { nudge: "x" } }, deps(run));
    expect(dec.act).toBe(false);
    if (!dec.act) expect(dec.reason).toContain("enabled");
    expect(seen).toHaveLength(0);
  });

  test("nor is anything forced while the whole feature is off", async () => {
    enroll(KEY);
    const { run, seen } = ghostRun(() => {});
    const dec = await runGhostTick(
      { sessionKey: KEY, forced: {} },
      deps(run, config({ enabled: false })),
    );
    expect(dec.act).toBe(false);
    expect(seen).toHaveLength(0);
  });

  test("the decision log says who asked and what for", async () => {
    enroll(KEY);
    const { run } = ghostRun((path) =>
      writeFileSync(path, JSON.stringify({ act: false, reason: "nothing new" })),
    );
    await runGhostTick(
      { sessionKey: KEY, trigger: "operator", forced: { nudge: "  the trip  " } },
      deps(run),
    );
    const [last] = readRecentDecisions(KEY, 1) as Array<Record<string, unknown>>;
    expect(last?.act).toBe(true);
    expect(last?.forced).toBe(true);
    expect(last?.trigger).toBe("operator");
    expect(last?.nudge).toBe("the trip");
  });

  test("a nudge is bounded", async () => {
    enroll(KEY);
    const { run, seen } = ghostRun(() => {});
    const dec = await runGhostTick(
      { sessionKey: KEY, forced: { nudge: "n".repeat(NUDGE_MAX_CHARS + 500) } },
      deps(run),
    );
    expect(dec.act && dec.nudge?.length).toBe(NUDGE_MAX_CHARS);
    expect(seen[0]!.input).not.toContain("n".repeat(NUDGE_MAX_CHARS + 1));
  });
});

describe("what a forced tick is told", () => {
  test("the request block says the decision is made and carries the nudge", () => {
    const block = operatorRequestBlock({ nudge: "ask about the trip" });
    expect(block).toContain("OPERATOR_REQUEST");
    expect(block).toContain("act:true");
    expect(block).toContain("OPERATOR_NUDGE");
    expect(block).toContain("ask about the trip");
    expect(operatorRequestBlock({})).not.toContain("OPERATOR_NUDGE");
  });

  test("the closing line differs only on a forced tick", () => {
    expect(ghostTickTail(KEY, { nudge: "x" })).toContain("act:true");
    expect(ghostTickTail(KEY)).not.toContain("OPERATOR_REQUEST");
    expect(ghostTickTail(KEY, null)).toBe(ghostTickTail(KEY));
  });

  test("forcedDecision keeps an act and replaces anything else", () => {
    const now = 2_000_000_000_000;
    const own = {
      act: true as const,
      tickAtMs: now,
      fireAtMs: now + 3 * H,
      brief: "mine",
      tags: ["t"],
      expiresAtMs: now + 30 * H,
      confidence: "high" as const,
    };
    expect(forcedDecision(own, {}, now, now)).toMatchObject({
      brief: "mine",
      fireAtMs: now + 3 * H,
    });
    expect(forcedDecision(own, { asap: true }, now, now).fireAtMs).toBe(now);
    const fallback = forcedDecision({ act: false, reason: "no", tickAtMs: now }, {}, now, now);
    expect(fallback).toMatchObject({ act: true, fireAtMs: now, confidence: "low", forced: true });
    expect(forcedFallbackBrief({}, "no")).not.toContain("in their words");
  });
});

describe("send-time rechecks", () => {
  const args = (sessionKey: SessionKey, forced: boolean, cfg = config()) => ({
    sessionKey,
    sessionPrefs: prefs.get(sessionKey)!,
    prefs,
    config: cfg,
    lastInboundMs: 0,
    nowMs: Date.now(),
    landing: { chatDb, contacts },
    forced,
  });

  test("a message nobody answered stops a chosen fire and not a forced one", () => {
    enroll(KEY);
    const id = prefs.recordFire({
      sessionKey: KEY,
      firedAtMs: Date.now() - 2 * H,
      brief: "earlier",
      tags: [],
    });
    prefs.markDelivered(id);
    expect(fireTimeGates(args(KEY, false)).ok).toBe(false);
    expect(fireTimeGates(args(KEY, true)).ok).toBe(true);
  });

  test("a chat switched off after the fire was queued stops both", () => {
    enroll(KEY, { enabled: false });
    expect(fireTimeGates(args(KEY, false)).ok).toBe(false);
    expect(fireTimeGates(args(KEY, true)).ok).toBe(false);
  });

  test("so does the feature being switched off", () => {
    enroll(KEY);
    expect(fireTimeGates(args(KEY, true, config({ enabled: false }))).ok).toBe(false);
  });
});

describe("a queued fire that is not sent says so", () => {
  // The chat's decision log is where the ghost's next look and the dashboard
  // read what happened. Before this, a dropped fire left only a log line and
  // the last thing on record was the decision to act.
  let crons: CronStore;
  let state: StateStore;
  beforeEach(() => {
    crons = new CronStore(dir);
    state = new StateStore(dir);
  });
  afterEach(() => {
    crons.close();
    state.close();
  });

  const queue = (key: SessionKey, payload: Record<string, unknown>) =>
    crons.create({
      sessionKey: key,
      systemEvent: `${BROWN_NOSE_PREFIX}${JSON.stringify({
        brief: "b",
        tags: [],
        confidence: "low",
        ghostTickAtMs: Date.now() - H,
        expiresAtMs: Date.now() + H,
        ...payload,
      })}`,
      schedule: { kind: "once", atMs: Date.now() },
      gracePeriodMs: 12 * H,
    });
  const fire = (job: ReturnType<typeof queue>) =>
    fireBrownNose(job, config(), state, {} as never, crons, prefs, undefined, {} as never);
  const lastNote = (key: SessionKey) =>
    (readRecentDecisions(key, 1) as Array<{ note?: string; reason?: string; act: boolean }>)[0];

  test("when its brief has expired", async () => {
    const key = "imessage:dm:+15550100081" as SessionKey;
    enroll(key);
    await fire(queue(key, { expiresAtMs: Date.now() - 10 * 60_000 }));
    expect(lastNote(key)).toMatchObject({ act: false, note: "fire-dropped" });
    expect(lastNote(key)?.reason).toContain("expired");
    expect(prefs.recentFires(key, 5)).toHaveLength(0);
  });

  test("when the chat was switched off after it was queued, forced or not", async () => {
    const key = "imessage:dm:+15550100082" as SessionKey;
    enroll(key, { enabled: false, disabledReason: "they asked" });
    await fire(queue(key, { forced: true, nudge: "x" }));
    expect(lastNote(key)).toMatchObject({ act: false, note: "fire-dropped" });
    expect(lastNote(key)?.reason).toContain("NOT sent");
    // The main model never ran: there is no fire on record.
    expect(prefs.recentFires(key, 5)).toHaveLength(0);
  });
});

describe("the main model's turn", () => {
  const base = {
    brief: "Ask how the trip went.",
    localTimeLabel: "Sat 2:00 PM",
    tags: ["x"],
    portalUrl: "https://example.com/u/abc",
  };

  test("a chosen fire keeps its veto", () => {
    const text = buildProactiveEnvelope(base);
    expect(text).toContain("Decision rubric");
    expect(text).toContain("KEEP_QUIET");
    expect(text).not.toContain("asked for this");
  });

  test("a forced fire has none, and says so over the persona's rule", () => {
    const text = buildProactiveEnvelope({ ...base, forced: { ownerName: "Robin" } });
    expect(text).toContain("[Proactive opportunity");
    expect(text).toContain("Robin");
    expect(text).toMatch(/KEEP_QUIET`? is not an answer/);
    // The rubric whose every branch ends in staying quiet is gone: the one
    // mention of KEEP_QUIET left is the sentence that rules it out.
    expect(text).not.toContain("Decision rubric");
    expect(text.split("KEEP_QUIET")).toHaveLength(2);
    expect(text).not.toContain("only if you act");
    expect(text).toContain("Ask how the trip went.");
  });

  test("the nudge is given in the operator's words, and only when there is one", () => {
    const withNudge = buildProactiveEnvelope({
      ...base,
      forced: { nudge: "mention the new album", ownerName: "Robin" },
    });
    expect(withNudge).toContain("mention the new album");
    expect(withNudge).toContain("in their own words");
    const without = buildProactiveEnvelope({ ...base, forced: {} });
    expect(without).not.toContain("in their own words");
    // No name configured: it still reads as a person.
    expect(without).toContain("operator");
  });

  test("the message must not say anyone asked", () => {
    const text = buildProactiveEnvelope({ ...base, forced: { nudge: "n" } });
    expect(text).toMatch(/without (hinting|saying|mentioning)|not (hint|say|mention)/i);
  });
});

describe("first-touch defaults are one function", () => {
  test("a DM and a group each get the config's default switch, and hours", () => {
    const cfg = config({ dms_enabled_by_default: true, groups_enabled_by_default: false });
    const dm = enrollmentDefaults(cfg.brown_nose, KEY);
    const group = enrollmentDefaults(cfg.brown_nose, GROUP);
    expect(dm.enabled).toBe(true);
    expect(group.enabled).toBe(false);
    expect(dm.activeHours.length).toBeGreaterThan(0);
    expect(group.activeHours.length).toBeGreaterThan(0);
    expect(dm.timezone).toBe(cfg.brown_nose.default_timezone);
    expect(dm.weeklyCap).toBeGreaterThan(0);
  });
});

describe("the fire record knows its job and who asked", () => {
  test("a fire is found by the job that queued it", () => {
    const id = prefs.recordFire({
      sessionKey: KEY,
      firedAtMs: 1_900_000_000_000,
      brief: "b",
      tags: ["t"],
      jobId: "job_1",
      forced: true,
      nudge: "the trip",
    });
    const fire = prefs.fireForJob("job_1");
    expect(fire).toMatchObject({ id, jobId: "job_1", forced: true, nudge: "the trip" });
    expect(prefs.fireForJob("job_2")).toBeNull();
  });

  test("a fire recorded the old way reads as not forced", () => {
    prefs.recordFire({ sessionKey: KEY, firedAtMs: 1_900_000_000_000, brief: "b", tags: [] });
    const [fire] = prefs.recentFires(KEY, 1);
    expect(fire?.forced).toBe(false);
    expect(fire?.jobId ?? null).toBeNull();
    expect(fire?.nudge ?? null).toBeNull();
  });

  test("recent fires across chats, newest first, with a floor", () => {
    prefs.recordFire({ sessionKey: KEY, firedAtMs: 1000, brief: "old", tags: [] });
    prefs.recordFire({ sessionKey: GROUP, firedAtMs: 3000, brief: "new", tags: [] });
    prefs.recordFire({ sessionKey: KEY, firedAtMs: 2000, brief: "mid", tags: [] });
    expect(prefs.recentFiresAll(10).map((f) => f.brief)).toEqual(["new", "mid", "old"]);
    expect(prefs.recentFiresAll(10, 2000).map((f) => f.brief)).toEqual(["new", "mid"]);
    expect(prefs.recentFiresAll(1)).toHaveLength(1);
  });
});

describe("two lines, one sandbox", () => {
  // A person's text-message chat and their iMessage chat share a sandbox
  // folder, and so one decisions.jsonl.
  test("each line reads its own decisions and not the other's", () => {
    // A number no other test in this file has written a decision for.
    const imessage = "imessage:dm:+15550100077" as SessionKey;
    const text = "sms:dm:+15550100077" as SessionKey;
    recordDecisionNote(imessage, { act: false, reason: "imessage look", tickAtMs: 1 });
    recordDecisionNote(text, { act: false, reason: "sms look", tickAtMs: 2 });
    const mine = (key: SessionKey) =>
      (readRecentDecisions(key, 10) as Array<{ reason?: string }>).map((d) => d.reason);
    expect(mine(imessage)).toEqual(["imessage look"]);
    expect(mine(text)).toEqual(["sms look"]);
  });
});

describe("what the chat shows of a fire", () => {
  const line = (over: Partial<HistoryLine>): HistoryLine => ({
    rowId: 1,
    timestampMs: 0,
    fromHandle: "",
    fromMe: false,
    text: "",
    isTapback: false,
    tapbackTargetIsMe: false,
    tapbackTargetHandle: "",
    ...over,
  });
  const T = 1_900_000_000_000;
  const sms = (lines: HistoryLine[]) => ({ chatDb, contacts, sms: { history: () => lines } });

  test("what Edmund wrote first in the window, stopping at their reply", () => {
    const lines = [
      line({ timestampMs: T - 1000, fromMe: true, text: "before the fire" }),
      line({ timestampMs: T + 1000, fromMe: true, text: "the proactive message" }),
      line({ timestampMs: T + 2000, fromMe: true, text: "and its second part" }),
      line({ timestampMs: T + 3000, fromMe: false, text: "their reply" }),
      line({ timestampMs: T + 4000, fromMe: true, text: "an answer to them" }),
    ];
    expect(unpromptedMessages(SMS_KEY, sms(lines), T, T + 60_000).map((m) => m.text)).toEqual([
      "the proactive message",
      "and its second part",
    ]);
  });

  test("nothing when they wrote first: that message was an answer", () => {
    const lines = [
      line({ timestampMs: T + 1000, fromMe: false, text: "hey" }),
      line({ timestampMs: T + 2000, fromMe: true, text: "hi" }),
    ];
    expect(unpromptedMessages(SMS_KEY, sms(lines), T, T + 60_000)).toEqual([]);
  });

  test("nothing, and no throw, when the chat cannot be read", () => {
    expect(unpromptedMessages(SMS_KEY, { chatDb, contacts }, T, T + 60_000)).toEqual([]);
    expect(unpromptedMessages(KEY, { chatDb, contacts }, T, T + 60_000)).toEqual([]);
  });
});
