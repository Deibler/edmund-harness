/**
 * The Brown nose pages' API: what the operator is told about a chat, and
 * the runs they start from the page (force a brownnose, ask the ghost).
 *
 * The ghost's look is stood in for, so nothing here runs a model or sends
 * anything. A run's later stages are read from the queue and the fire
 * record, which is what these tests move by hand.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brownnoseRoutes } from "../dashboard/server/routes/brownnose.ts";
import {
  type ChatFacts,
  type StoredDecision,
  chatStatus,
  countDecisions,
  countFires,
  decisionKind,
  emptyWeek,
  fireResult,
  forceChecks,
} from "../dashboard/server/services/brownnose.ts";
import type { BnDetail, BnOverview, BnRunDto } from "../dashboard/server/types.ts";
import { type Config, ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { type FireRecord, GhostPrefsStore } from "../src/ghost/prefs.ts";
import {
  decodeBrownNoseSystemEvent,
  enqueueBrownNoseFire,
  isBrownNoseEvent,
} from "../src/ghost/queue.ts";
import {
  type GhostDecision,
  NUDGE_MAX_CHARS,
  recordDecisionNote,
  type runGhostTick,
} from "../src/ghost/think.ts";
import { ChatDb } from "../src/imessage/db.ts";
import type { HistoryLine } from "../src/imessage/types.ts";
import { AddressBook } from "../src/sessions/address-book.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

// Numbers no other test file writes a decision log for.
const JORDAN = "imessage:dm:+15550100201" as SessionKey;
const SAM = "imessage:dm:+15550100202" as SessionKey;
const TEXTS = "sms:dm:+15550100203" as SessionKey;
const GROUP = "imessage:group:chat000000000000000201" as SessionKey;
const H = 3_600_000;
const EVERY_DAY = (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((dow) => ({
  dow,
  start: "00:00",
  end: "23:59",
}));

let dataDir: string;
let state: StateStore;
let crons: CronStore;
let prefs: GhostPrefsStore;
let chat: ReturnType<typeof emptyChatDb>;
let chatDb: ChatDb;
const contacts = new ContactBook([], new AddressBook());

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "edmund-dash-bn-"));
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  prefs = new GhostPrefsStore(dataDir);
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
  crons.close();
  state.close();
  chatDb.close();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

function config(over: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: { names: ["Robin"] },
    paths: { data_dir: dataDir },
    brown_nose: {
      enabled: true,
      intensity: 5,
      schedule_jitter_min_minutes: 0,
      schedule_jitter_max_minutes: 1,
      ...over,
    },
  });
}

const session = (key: SessionKey, lastInboundMs = Date.now() - 6 * H) =>
  state.upsertSession({
    sessionKey: key,
    claudeSessionId: null,
    chatGuid: "",
    isGroup: key.includes(":group:") ? 1 : 0,
    lastInboundMs,
    lastOutboundMs: 0,
  });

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

type Tick = typeof runGhostTick;

/** A look that ends when the test says so. */
function heldTick() {
  const calls: Parameters<Tick>[0][] = [];
  let release: (d: GhostDecision) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const tick = ((input) => {
    calls.push(input);
    return new Promise<GhostDecision>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
  }) as Tick;
  return {
    tick,
    calls,
    /** End the look, and let the route queue what it decided. */
    finish: async (d: GhostDecision) => {
      release(d);
      await Bun.sleep(5);
    },
    crash: async (message: string) => {
      fail(new Error(message));
      await Bun.sleep(5);
    },
  };
}

const act = (over: Partial<GhostDecision & { act: true }> = {}): GhostDecision => ({
  act: true,
  tickAtMs: Date.now(),
  fireAtMs: Date.now(),
  brief: "Ask how the trip went.",
  tags: ["follow-up"],
  expiresAtMs: Date.now() + 24 * H,
  confidence: "medium",
  ...over,
});

function app(over: Partial<Parameters<typeof brownnoseRoutes>[0]> = {}) {
  return brownnoseRoutes({ state, prefs, contacts, chatDb, config: config(), crons, ...over });
}
type App = ReturnType<typeof app>;

const path = (key: SessionKey, rest = "") => `/${encodeURIComponent(key)}${rest}`;
async function post(a: App, url: string, body?: unknown) {
  const res = await a.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const overview = async (a: App) => (await (await a.request("/")).json()) as BnOverview;
const detail = async (a: App, key: SessionKey) =>
  (await (await a.request(path(key))).json()) as BnDetail;
const queuedJobs = (key: SessionKey) =>
  crons.listActive(key).filter((j) => isBrownNoseEvent(j.systemEvent));

describe("forcing a brownnose", () => {
  test("it answers at once, and the page follows the run to the message", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });

    const started = await post(a, path(JORDAN, "/force"), { nudge: "  the trip  ", when: "now" });
    expect(started.status).toBe(200);
    const run = started.body.run as BnRunDto;
    expect(run).toMatchObject({ stage: "thinking", live: true, mode: "force", nudge: "the trip" });

    // The ghost was asked the operator's way: forced, with the nudge, now.
    expect(ghost.calls).toHaveLength(1);
    expect(ghost.calls[0]).toMatchObject({
      sessionKey: JORDAN,
      trigger: "operator",
      forced: { nudge: "the trip", asap: true },
    });

    // While it thinks, both pages say so.
    const during = await overview(a);
    expect(during.runs[0]).toMatchObject({ id: run.id, stage: "thinking" });
    expect(during.sessions.find((s) => s.sessionKey === JORDAN)?.running).toBe(true);
    expect((await detail(a, JORDAN)).checks.some((c) => c.rule === "running")).toBe(true);

    // The ghost finishes: the message is queued, forced, with the nudge.
    await ghost.finish(act({ forced: true, nudge: "the trip" }));
    const queued = await detail(a, JORDAN);
    expect(queued.runs[0]).toMatchObject({ stage: "queued", live: true });
    expect(queued.queued).toHaveLength(1);
    expect(queued.queued[0]).toMatchObject({ forced: true, nudge: "the trip" });
    expect(queued.status.code).toBe("queued");
    const jobId = queued.runs[0]!.jobId!;
    expect(decodeBrownNoseSystemEvent(crons.get(jobId)!.systemEvent)?.forced).toBe(true);

    // The daemon picks it up: the main model is writing.
    const fireId = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now(),
      brief: "Ask how the trip went.",
      tags: ["follow-up"],
      jobId,
      forced: true,
      nudge: "the trip",
    });
    crons.markFired(crons.get(jobId)!, Date.now());
    expect((await detail(a, JORDAN)).runs[0]).toMatchObject({ stage: "writing", live: true });

    // It is delivered.
    prefs.markDelivered(fireId);
    const sent = await detail(a, JORDAN);
    expect(sent.runs[0]).toMatchObject({ stage: "sent", live: false });
    expect(sent.runs[0]!.fire).toMatchObject({ result: "sent", forced: true, nudge: "the trip" });
    expect(sent.fires[0]).toMatchObject({ result: "sent", forced: true });
  });

  test("the ghost picking the moment is passed on as such", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/force"), { when: "ghost" });
    expect(ghost.calls[0]?.forced).toEqual({ nudge: undefined, asap: false });
    await ghost.finish(act());
  });

  test("a nudge is cut to its limit, and an empty one is none", async () => {
    session(JORDAN);
    session(SAM);
    enroll(JORDAN);
    enroll(SAM);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    const long = await post(a, path(JORDAN, "/force"), { nudge: "n".repeat(NUDGE_MAX_CHARS + 50) });
    expect((long.body.run as BnRunDto).nudge).toHaveLength(NUDGE_MAX_CHARS);
    const blank = await post(a, path(SAM, "/force"), { nudge: "   " });
    expect((blank.body.run as BnRunDto).nudge).toBeNull();
    await ghost.finish(act());
  });

  test("a second ask on a chat the ghost is working on is refused", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    expect((await post(a, path(JORDAN, "/force"), {})).status).toBe(200);
    expect((await post(a, path(JORDAN, "/force"), {})).status).toBe(409);
    expect((await post(a, path(JORDAN, "/ask"))).status).toBe(409);
    expect(ghost.calls).toHaveLength(1);
    await ghost.finish(act());
  });

  test("a chat that is switched off is not forced, and no look runs", async () => {
    session(JORDAN);
    enroll(JORDAN, { enabled: false, disabledReason: "they asked" });
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    const res = await post(a, path(JORDAN, "/force"), { nudge: "x" });
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toContain("switched off");
    expect(ghost.calls).toHaveLength(0);
    expect((await overview(a)).runs).toHaveLength(0);
  });

  test("a chat never set up is set up by the force, when its kind starts on", async () => {
    session(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    expect(prefs.get(JORDAN)).toBeNull();
    expect((await post(a, path(JORDAN, "/force"), {})).status).toBe(200);
    expect(prefs.get(JORDAN)?.enabled).toBe(true);
    await ghost.finish(act());
  });

  test("when its kind starts off, the force is refused and leaves no settings behind", async () => {
    session(GROUP);
    const ghost = heldTick();
    const a = app({
      runTick: ghost.tick,
      config: config({ groups_enabled_by_default: false }),
    });
    const res = await post(a, path(GROUP, "/force"), {});
    expect(res.status).toBe(409);
    expect(prefs.get(GROUP)).toBeNull();
    expect(ghost.calls).toHaveLength(0);
  });

  test("a chat that does not exist is refused", async () => {
    const a = app({ runTick: heldTick().tick });
    expect((await post(a, path(JORDAN, "/force"), {})).status).toBe(400);
  });

  test("it takes the place of what was queued, and says so", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const earlier = enqueueBrownNoseFire({
      sessionKey: JORDAN,
      decision: act({ fireAtMs: Date.now() + 5 * H }) as GhostDecision & { act: true },
      config: config(),
      crons,
      noJitter: true,
    });
    expect(earlier.enqueued).toBe(true);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    // Said before the button is pressed…
    expect((await detail(a, JORDAN)).checks.map((c) => c.effect)).toContain("replaces");
    await post(a, path(JORDAN, "/force"), {});
    await ghost.finish(act({ forced: true }));
    // …and after.
    const d = await detail(a, JORDAN);
    expect(d.runs[0]).toMatchObject({ stage: "queued", replaced: 1 });
    expect(queuedJobs(JORDAN)).toHaveLength(1);
  });

  test("the main model staying quiet anyway is shown as not sent", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/force"), {});
    await ghost.finish(act({ forced: true }));
    const jobId = (await detail(a, JORDAN)).runs[0]!.jobId!;
    const fireId = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now(),
      brief: "b",
      tags: [],
      jobId,
      forced: true,
    });
    prefs.recordOutcome(fireId, "vetoed");
    crons.markFired(crons.get(jobId)!, Date.now());
    const d = await detail(a, JORDAN);
    expect(d.runs[0]).toMatchObject({ stage: "kept_quiet", live: false });
    expect(d.fires[0]?.result).toBe("kept_quiet");
    // A message that never reached them does not count against the week.
    expect(d.weeklyUsed).toBe(0);
  });

  test("a queued message dropped at send time shows the reason it was dropped", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/force"), {});
    await ghost.finish(act({ forced: true }));
    const jobId = (await detail(a, JORDAN)).runs[0]!.jobId!;
    crons.markFired(crons.get(jobId)!, Date.now());
    recordDecisionNote(JORDAN, {
      act: false,
      reason: "the queued message was NOT sent: this chat was switched off after it was queued",
      tickAtMs: Date.now(),
      note: "fire-dropped",
    });
    const run = (await detail(a, JORDAN)).runs[0]!;
    expect(run.stage).toBe("not_sent");
    expect(run.detail).toContain("switched off after it was queued");
  });

  test("cancelling the queued message ends the run as cancelled", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/force"), {});
    await ghost.finish(act({ forced: true }));
    const jobId = (await detail(a, JORDAN)).runs[0]!.jobId!;
    expect((await post(a, path(JORDAN, `/queued/${jobId}/cancel`))).status).toBe(200);
    expect((await detail(a, JORDAN)).runs[0]).toMatchObject({ stage: "cancelled", live: false });
  });

  test("a look that throws is shown as failed, with what it said", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/force"), {});
    await ghost.crash("model process died");
    const run = (await detail(a, JORDAN)).runs[0]!;
    expect(run).toMatchObject({ stage: "failed", live: false });
    expect(run.detail).toContain("model process died");
    // The chat is free to be asked again.
    expect((await post(a, path(JORDAN, "/force"), {})).status).toBe(200);
    await ghost.finish(act());
  });
});

describe("asking the ghost", () => {
  test("it may say no, and its choice to leave the chat alone is kept", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    const started = await post(a, path(JORDAN, "/ask"));
    expect((started.body.run as BnRunDto).mode).toBe("ask");
    // Not forced: the ghost decides.
    expect(ghost.calls[0]?.forced).toBeUndefined();
    expect(ghost.calls[0]?.trigger).toBe("operator");

    const until = Date.now() + 12 * H;
    await ghost.finish({
      act: false,
      reason: "the ball is in their court",
      tickAtMs: Date.now(),
      snoozeUntilMs: until,
    });
    const d = await detail(a, JORDAN);
    expect(d.runs[0]).toMatchObject({ stage: "said_no", live: false });
    expect(d.runs[0]!.detail).toContain("the ball is in their court");
    expect(queuedJobs(JORDAN)).toHaveLength(0);
    expect(prefs.get(JORDAN)?.snoozeUntilMs).toBe(until);
  });

  test("a yes is queued like any message the ghost chose", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/ask"));
    await ghost.finish(act({ fireAtMs: Date.now() + 2 * H }));
    const d = await detail(a, JORDAN);
    expect(d.runs[0]?.stage).toBe("queued");
    expect(d.queued[0]?.forced).toBe(false);
  });

  test("a yes the queue refuses is said, and written where the next look sees it", async () => {
    // A chat whose decision log nothing else in this file writes to.
    const LOGGED = "imessage:dm:+15550100205" as SessionKey;
    session(LOGGED);
    enroll(LOGGED);
    // A message reached them an hour ago: the 48h spacing refuses a chosen one.
    const id = prefs.recordFire({
      sessionKey: LOGGED,
      firedAtMs: Date.now() - H,
      brief: "earlier",
      tags: [],
    });
    prefs.markDelivered(id);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(LOGGED, "/ask"));
    await ghost.finish(act({ expiresAtMs: Date.now() + 6 * H }));
    const d = await detail(a, LOGGED);
    expect(d.runs[0]?.stage).toBe("queue_failed");
    expect(d.runs[0]?.detail).toContain("48h");
    expect(d.decisions).toHaveLength(1);
    expect(d.decisions[0]).toMatchObject({ kind: "note" });
    expect(d.decisions[0]?.reason).toContain("enqueue failed");
    expect(queuedJobs(LOGGED)).toHaveLength(0);
  });

  test("spacing counts from a message that reached them, not one the main model vetoed", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const id = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now() - H,
      brief: "vetoed",
      tags: [],
    });
    prefs.recordOutcome(id, "vetoed");
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    await post(a, path(JORDAN, "/ask"));
    await ghost.finish(act({ expiresAtMs: Date.now() + 6 * H }));
    expect((await detail(a, JORDAN)).runs[0]?.stage).toBe("queued");
  });
});

describe("runs on the page", () => {
  test("a finished run can be dismissed; one still thinking cannot", async () => {
    session(JORDAN);
    enroll(JORDAN);
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    const run = (await post(a, path(JORDAN, "/ask"))).body.run as BnRunDto;
    expect((await post(a, `/runs/${run.id}/dismiss`)).status).toBe(409);
    await ghost.finish({ act: false, reason: "nothing new", tickAtMs: Date.now() });
    expect((await post(a, `/runs/${run.id}/dismiss`)).status).toBe(200);
    expect((await overview(a)).runs).toHaveLength(0);
    expect((await post(a, "/runs/nope/dismiss")).status).toBe(404);
  });

  test("no more than two looks run at once", async () => {
    const third = "imessage:dm:+15550100204" as SessionKey;
    for (const k of [JORDAN, SAM, third]) {
      session(k);
      enroll(k);
    }
    const ghost = heldTick();
    const a = app({ runTick: ghost.tick });
    expect((await post(a, path(JORDAN, "/ask"))).status).toBe(200);
    expect((await post(a, path(SAM, "/ask"))).status).toBe(200);
    const res = await post(a, path(third, "/ask"));
    expect(res.status).toBe(409);
    expect(ghost.calls).toHaveLength(2);
  });
});

describe("a queued message", () => {
  test("send now makes it the operator's own ask and moves it to this moment", async () => {
    session(JORDAN);
    enroll(JORDAN);
    // Due in two hours and dead in three: sent now it must still outlive a
    // wait for allowed hours.
    const later = Date.now() + 2 * H;
    const res = enqueueBrownNoseFire({
      sessionKey: JORDAN,
      decision: act({ fireAtMs: later, expiresAtMs: later + H }) as GhostDecision & { act: true },
      config: config(),
      crons,
      noJitter: true,
    });
    if (!res.enqueued) throw new Error("fixture not queued");
    const a = app();
    const before = Date.now();
    expect((await post(a, path(JORDAN, `/queued/${res.jobId}/send-now`))).status).toBe(200);
    const job = crons.get(res.jobId)!;
    expect(job.nextFireMs).toBeGreaterThanOrEqual(before);
    expect(job.nextFireMs).toBeLessThan(before + 5_000);
    const payload = decodeBrownNoseSystemEvent(job.systemEvent)!;
    expect(payload.forced).toBe(true);
    expect(payload.brief).toBe("Ask how the trip went.");
    expect(payload.expiresAtMs).toBeGreaterThanOrEqual(before + 12 * H);
  });

  test("another chat's job, or one that is not a brownnose, is not touched", async () => {
    session(JORDAN);
    session(SAM);
    enroll(JORDAN);
    const res = enqueueBrownNoseFire({
      sessionKey: JORDAN,
      decision: act({ fireAtMs: Date.now() + H }) as GhostDecision & { act: true },
      config: config(),
      crons,
      noJitter: true,
    });
    if (!res.enqueued) throw new Error("fixture not queued");
    const a = app();
    expect((await post(a, path(SAM, `/queued/${res.jobId}/send-now`))).status).toBe(404);
    expect((await post(a, path(SAM, `/queued/${res.jobId}/cancel`))).status).toBe(404);
    expect(decodeBrownNoseSystemEvent(crons.get(res.jobId)!.systemEvent)?.forced).toBeUndefined();
  });
});

describe("the overview", () => {
  test("counts the week from the decision logs and the fire records", async () => {
    session(JORDAN);
    session(SAM);
    enroll(JORDAN);
    enroll(SAM);
    const now = Date.now();
    const log = (key: SessionKey, d: Partial<StoredDecision> & { act: boolean }) =>
      recordDecisionNote(key, { tickAtMs: now - H, ...d } as never);
    log(JORDAN, { act: false, reason: "pre-screen: nothing new" });
    log(JORDAN, { act: false, reason: "nothing worth saying" });
    log(JORDAN, { act: false, reason: "cooldown: cooldown active", gate: { name: "cooldown" } });
    log(SAM, { act: true, brief: "b", forced: true });
    log(SAM, { act: false, reason: "old", tickAtMs: now - 9 * 24 * H });

    const fire = (
      key: SessionKey,
      over: { delivered?: boolean; outcome?: FireRecord["outcome"] },
    ) => {
      const id = prefs.recordFire({
        sessionKey: key,
        firedAtMs: now - 2 * H,
        brief: "b",
        tags: [],
      });
      if (over.delivered) prefs.markDelivered(id);
      if (over.outcome) prefs.recordOutcome(id, over.outcome);
    };
    fire(JORDAN, { delivered: true, outcome: "engaged" });
    fire(JORDAN, { outcome: "vetoed" });
    fire(SAM, { delivered: true, outcome: "ignored" });

    const o = await overview(app());
    expect(o.week).toMatchObject({
      looks: 3,
      screenedOut: 1,
      ghostNo: 1,
      ruleHeld: 1,
      decidedToAct: 1,
      forced: 1,
      sent: 2,
      keptQuiet: 1,
      replied: 1,
      ignored: 1,
    });
    expect(o.counts).toMatchObject({ chats: 2, on: 2 });
    expect(o.recentFires).toHaveLength(3);
    const jordan = o.sessions.find((s) => s.sessionKey === JORDAN)!;
    expect(jordan.lastLook?.kind).toBe("rule");
    // One reached them; the vetoed one does not count.
    expect(jordan.weeklyUsed).toBe(1);
  });

  test("a fire the record calls unsent is shown as sent when the chat shows the message", async () => {
    session(TEXTS);
    enroll(TEXTS);
    const firedAtMs = Date.now() - 3 * H;
    prefs.recordFire({ sessionKey: TEXTS, firedAtMs, brief: "b", tags: [] });
    const line = (atMs: number, fromMe: boolean, text: string): HistoryLine => ({
      rowId: atMs,
      timestampMs: atMs,
      fromHandle: "",
      fromMe,
      text,
      isTapback: false,
      tapbackTargetIsMe: false,
      tapbackTargetHandle: "",
    });
    const sms = { history: () => [line(firedAtMs + 60_000, true, "how was the trip?")] };
    const o = await overview(app({ sms }));
    expect(o.recentFires[0]).toMatchObject({ result: "sent" });
    expect(o.recentFires[0]!.sent).toEqual([
      { atMs: firedAtMs + 60_000, text: "how was the trip?" },
    ]);
    // Without the line's own store the same record has nothing to show.
    const blind = await overview(app());
    expect(blind.recentFires[0]!.sent).toEqual([]);
  });
});

describe("what a chat is told to be doing", () => {
  const facts = (over: Partial<ChatFacts> = {}): ChatFacts => ({
    config: config(),
    prefs: prefs.get(JORDAN),
    fires: prefs.recentFires(JORDAN, 20),
    lastInboundMs: Date.now() - 6 * H,
    queued: [],
    nowMs: Date.now(),
    ...over,
  });
  const delivered = (agoMs: number) => {
    const id = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now() - agoMs,
      brief: "b",
      tags: [],
    });
    prefs.markDelivered(id);
    return id;
  };

  test("in the order the gates would stop it", () => {
    expect(chatStatus(facts()).code).toBe("not_enrolled");
    enroll(JORDAN);
    expect(chatStatus(facts()).code).toBe("ready");
    expect(chatStatus(facts({ config: config({ enabled: false }) })).code).toBe("global_off");

    prefs.upsert(JORDAN, { enabled: false, disabledReason: "they asked" });
    expect(chatStatus(facts())).toMatchObject({ code: "off" });
    expect(chatStatus(facts()).detail).toContain("they asked");
    prefs.upsert(JORDAN, { enabled: true, activeHours: [] });
    expect(chatStatus(facts()).code).toBe("no_hours");
    prefs.upsert(JORDAN, { activeHours: EVERY_DAY });

    // A message out with no answer.
    const id = delivered(2 * H);
    expect(chatStatus(facts({ lastInboundMs: Date.now() - 6 * H })).code).toBe("waiting_reply");
    // They answered: now it is resting.
    prefs.recordOutcome(id, "engaged");
    expect(chatStatus(facts({ lastInboundMs: Date.now() - H })).code).toBe("resting");
  });

  test("the weekly limit, counted in messages that reached them", () => {
    enroll(JORDAN);
    // Intensity 4: two a week, two days apart. Two reached them four and five
    // days ago, so the rest is over and the limit is what holds.
    const cfg = config({ intensity: 4 });
    for (const ago of [5 * 24 * H, 4 * 24 * H]) prefs.recordOutcome(delivered(ago), "engaged");
    const at = { config: cfg, lastInboundMs: Date.now() - H };
    expect(chatStatus(facts(at)).code).toBe("weekly_cap");
    // A third the main model vetoed changes nothing: it reached nobody.
    const vetoed = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now() - 3 * 24 * H,
      brief: "b",
      tags: [],
    });
    prefs.recordOutcome(vetoed, "vetoed");
    expect(chatStatus(facts(at)).detail).toContain("2 of 2");
  });

  test("a queued message outranks everything but the switches", () => {
    enroll(JORDAN);
    const queued = [
      {
        jobId: "j",
        sessionKey: JORDAN,
        label: "x",
        nextFireMs: Date.now() + H,
        createdAt: Date.now(),
        brief: "b",
        tags: [],
        expiresAtMs: null,
        confidence: null,
        forced: false,
        nudge: null,
      },
    ];
    expect(chatStatus(facts({ queued }))).toMatchObject({
      code: "queued",
      untilMs: queued[0]!.nextFireMs,
    });
  });

  test("the ghost leaving a chat alone ends when they write", () => {
    enroll(JORDAN);
    prefs.setSnooze(JORDAN, Date.now() + 10 * H);
    expect(chatStatus(facts({ lastInboundMs: Date.now() - 6 * H })).code).toBe("snoozed");
    expect(chatStatus(facts({ lastInboundMs: Date.now() + 1000 })).code).toBe("ready");
  });

  test("outside allowed hours says when they open", () => {
    enroll(JORDAN, { activeHours: [{ dow: "mon", start: "09:00", end: "10:00" }] });
    // A Wednesday.
    const wed = Date.parse("2026-06-17T16:00:00Z");
    const s = chatStatus(facts({ nowMs: wed, lastInboundMs: wed - 6 * H }));
    expect(s.code).toBe("outside_hours");
    expect(s.untilMs).toBeGreaterThan(wed);
  });
});

describe("what a force will run into, said before it is pressed", () => {
  const facts = (over: Partial<Parameters<typeof forceChecks>[0]> = {}) => ({
    config: config(),
    prefs: prefs.get(JORDAN),
    fires: prefs.recentFires(JORDAN, 20),
    lastInboundMs: Date.now() - 6 * H,
    queued: [],
    nowMs: Date.now(),
    running: false,
    startsEnabled: true,
    ...over,
  });
  const effects = (over: Partial<Parameters<typeof forceChecks>[0]> = {}) =>
    forceChecks(facts(over)).map((c) => `${c.effect}:${c.rule}`);

  test("nothing, on a chat with nothing in the way", () => {
    enroll(JORDAN);
    expect(effects()).toEqual([]);
    // Never set up, and its kind starts on: also nothing.
    expect(effects({ prefs: null })).toEqual([]);
  });

  test("what stops it: off, no hours, the feature off, the ghost busy", () => {
    enroll(JORDAN, { enabled: false });
    expect(effects()).toContain("blocks:off");
    prefs.upsert(JORDAN, { enabled: true, activeHours: [] });
    expect(effects()).toContain("blocks:no_hours");
    expect(effects({ config: config({ enabled: false }) })).toEqual(["blocks:global_off"]);
    expect(effects({ running: true })).toContain("blocks:running");
    expect(effects({ prefs: null, startsEnabled: false })).toEqual(["blocks:off"]);
  });

  test("what it skips, and what it waits for", () => {
    enroll(JORDAN, { activeHours: [{ dow: "mon", start: "09:00", end: "10:00" }] });
    const wed = Date.parse("2026-06-17T16:00:00Z");
    expect(effects({ nowMs: wed })).toEqual(["waits:outside_hours"]);

    prefs.upsert(JORDAN, { activeHours: EVERY_DAY });
    const id = prefs.recordFire({
      sessionKey: JORDAN,
      firedAtMs: Date.now() - 2 * H,
      brief: "b",
      tags: [],
    });
    prefs.markDelivered(id);
    expect(effects()).toContain("overridden:waiting_reply");
    prefs.recordOutcome(id, "engaged");
    expect(effects({ lastInboundMs: Date.now() - H })).toContain("overridden:spacing");

    prefs.setSnooze(JORDAN, Date.now() + 10 * H);
    expect(effects({ lastInboundMs: Date.now() - 6 * H })).toContain("overridden:snoozed");
  });
});

describe("reading the logs", () => {
  test("each line of the decision log is one kind of thing", () => {
    const d = (over: Partial<StoredDecision>): StoredDecision => ({
      act: false,
      tickAtMs: 1,
      ...over,
    });
    expect(decisionKind(d({ act: true, brief: "b" }))).toBe("act");
    expect(decisionKind(d({ reason: "pre-screen: nothing new" }))).toBe("prescreen_no");
    expect(decisionKind(d({ reason: "cooldown: 3h left", gate: {} }))).toBe("rule");
    expect(decisionKind(d({ reason: "weekly_cap: 3 of 3" }))).toBe("rule");
    expect(decisionKind(d({ reason: "ghost spawn failed (attempt 2/2)" }))).toBe("error");
    expect(decisionKind(d({ reason: "the ball is in their court" }))).toBe("ghost_no");
    expect(decisionKind(d({ reason: "x", note: "fire-dropped" }))).toBe("note");
    // Notes written before they were marked.
    expect(decisionKind(d({ reason: "prior ACT was NOT delivered — enqueue failed" }))).toBe(
      "note",
    );
  });

  test("a note is not a look, and a dropped fire is counted as never sent", () => {
    const week = emptyWeek();
    countDecisions(
      week,
      [
        { act: true, tickAtMs: 10, brief: "b" },
        { act: false, tickAtMs: 10, reason: "x", note: "fire-dropped" },
        { act: false, tickAtMs: 10, reason: "no" },
        { act: false, tickAtMs: 1, reason: "before the window" },
      ],
      5,
    );
    expect(week).toMatchObject({ looks: 2, decidedToAct: 1, ghostNo: 1, notSent: 1 });
  });

  test("what became of a fire", () => {
    const now = 2_000_000_000_000;
    const f = (over: Partial<FireRecord>): FireRecord =>
      ({
        id: 1,
        sessionKey: JORDAN,
        firedAtMs: now - 60_000,
        brief: "b",
        tags: [],
        outcome: null,
        outcomeAtMs: null,
        reactionGlyph: null,
        delivered: false,
        ...over,
      }) as FireRecord;
    expect(fireResult(f({ delivered: true }), now)).toBe("sent");
    expect(fireResult(f({ outcome: "vetoed" }), now)).toBe("kept_quiet");
    expect(fireResult(f({ outcome: "error" }), now)).toBe("failed");
    // Started a minute ago: the main model is still at it.
    expect(fireResult(f({}), now)).toBe("writing");
    // Started hours ago and never finished.
    expect(fireResult(f({ firedAtMs: now - 3 * H }), now)).toBe("interrupted");

    const week = emptyWeek();
    countFires(
      week,
      [
        f({ delivered: true, outcome: "engaged" }),
        f({ delivered: true, outcome: "reacted" }),
        f({ delivered: true }),
        f({ outcome: "vetoed" }),
        f({ firedAtMs: now - 3 * H }),
        f({ delivered: true, firedAtMs: 1 }),
      ],
      now - 24 * H,
      now,
    );
    expect(week).toMatchObject({
      sent: 3,
      replied: 1,
      reacted: 1,
      awaiting: 1,
      keptQuiet: 1,
      failed: 1,
    });
  });
});
