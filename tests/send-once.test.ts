/**
 * One answer to one message.
 *
 * A queued reply had three senders that did not know of each other (a turn, a
 * recovery turn and the outbox drainer). A retry was checked against the
 * conversation before it waited its turn and not after. And a retried event is
 * its old text behind a `[Retry n/m]` mark, so whatever told an event by how it
 * begins took it for something else: a relay's depth started again at zero.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSmsDeliverer } from "../src/channels/deliver.ts";
import { handleBatch } from "../src/channels/turn.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { withoutRetryMark } from "../src/cron/retry-marker.ts";
import { CronStore } from "../src/cron/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { TypingSession } from "../src/imessage/typing.ts";
import type { runModel } from "../src/model/runner.ts";
import { drainOutbox, resetDrainState } from "../src/recovery/outbox-drainer.ts";
import { runRecoveryTurn } from "../src/recovery/turn.ts";
import { buildRelayEnvelope, parseInboundDepth } from "../src/relay/relay.ts";
import { fireJob } from "../src/scheduler/fire.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const root = mkdtempSync(join(tmpdir(), "send-once-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "sms:dm:+15550103001" as SessionKey;
const GUID = "sms:+15550103001";
const QUEUED = "The reply that never went.";
type Run = typeof runModel;
const ended = (reply: string) =>
  ({ ok: true, backend: "claude", reply, claudeSessionId: "s" }) as unknown as Awaited<
    ReturnType<Run>
  >;

let n = 0;
let dataDir: string;
let state: StateStore;
let crons: CronStore;
/** Everything that reached the person, in order. */
let sent: string[];

const config = (behavior: Record<string, unknown> = {}) =>
  ConfigSchema.parse({
    paths: { data_dir: dataDir },
    self: { handles: [] },
    identity: {},
    allowlist: {},
    announcements: { enabled: false },
    behavior: { auto_typing: false, ...behavior },
  });

const deliver = async ({ text }: { text: string }) => {
  // A real send takes seconds; two that overlap are the case.
  await Bun.sleep(25);
  sent.push(text);
  return { sent: 1, sentChunks: [text], errors: [], silenced: false };
};

const message = (over: Partial<InboundMessage> = {}): InboundMessage => ({
  rowId: 1,
  msgGuid: "G1",
  fromMe: false,
  // Nobody named: a person's file would be made in the real persona folder.
  fromHandle: "",
  chatIdentifier: "+15550103001",
  chatGuid: GUID,
  isGroup: false,
  service: "SMS",
  timestampMs: Date.now(),
  attachments: [],
  attachmentTranscripts: {},
  text: "Are you there?",
  replyToGuid: null,
  ...over,
});

const depsFor = (cfg = config()) =>
  ({
    config: cfg,
    state,
    crons,
    contacts: { label: () => null, displayName: () => null },
    echoes: { recordSent: () => {} },
    activeSessions: new Set(),
    turnControllers: new Map(),
    chatDb: { query: () => ({ all: () => [], get: () => null }) },
    sms: { history: () => [] },
    alert: { notify: async () => {} },
    pipeline: { enqueue: () => {} },
  }) as never;

beforeEach(() => {
  dataDir = join(root, `d${n++}`);
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  sent = [];
  resetDrainState();
  setSmsDeliverer(deliver);
});
afterEach(() => {
  setSmsDeliverer(null);
  crons.close();
  state.close();
});

function queue(atMs = Date.now() - 5_000) {
  state.putOutbox({
    sessionKey: KEY,
    replyText: QUEUED,
    chatGuid: GUID,
    isGroup: 0,
    service: "SMS",
    nowMs: atMs,
  });
}

const drain = () =>
  drainOutbox({
    state,
    config: config(),
    echoes: new EchoCache(),
    crons,
    deliver: deliver as never,
  });

const recover = (at: number, run: Run) =>
  runRecoveryTurn(
    KEY,
    {
      errorClass: "unknown",
      healed: false,
      rawError: null,
      unanswered: [message({ timestampMs: at })],
      nowMs: Date.now(),
    },
    {
      config: config(),
      state,
      chatDb: { query: () => ({ all: () => [], get: () => null }) } as never,
      echoes: new EchoCache(),
      locks: new SessionLocks(),
      run,
    },
  );

describe("a queued reply", () => {
  const answer: Run = async () => ended("Yes, here.");

  test("is sent once when the drainer and a turn both have it", async () => {
    queue();
    await Promise.all([drain(), handleBatch(KEY, [message()], depsFor(), { run: answer })]);
    expect(sent.filter((t) => t === QUEUED)).toHaveLength(1);
    expect(state.getOutbox(KEY)).toBeNull();
    // The turn waited, found it gone, and answered what it was started for.
    expect(sent).toEqual([QUEUED, "Yes, here."]);
  });

  test("is sent once when a turn is at it and the drainer comes round", async () => {
    queue();
    const turn = handleBatch(KEY, [message()], depsFor(), { run: answer });
    await Bun.sleep(5);
    await Promise.all([turn, drain(), drain()]);
    expect(sent.filter((t) => t === QUEUED)).toHaveLength(1);
  });

  test("is the answer: a recovery turn that waited for it does not write another", async () => {
    const at = Date.now() - 10_000;
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: null,
      chatGuid: GUID,
      isGroup: 0,
      lastInboundMs: at,
      lastOutboundMs: at - 1_000,
    });
    queue(at + 1_000);
    let asked = 0;
    const [, res] = await Promise.all([
      drain(),
      recover(at, async () => {
        asked++;
        return ended("A second answer.");
      }),
    ]);
    expect(sent).toEqual([QUEUED]);
    expect(asked).toBe(0);
    expect(res).toMatchObject({ ok: true });
  });

  test("that was sent while the drainer was busy elsewhere is not sent from its list", async () => {
    const other = "sms:dm:+15550103002" as SessionKey;
    state.putOutbox({
      sessionKey: other,
      replyText: "Theirs.",
      chatGuid: "sms:+15550103002",
      isGroup: 0,
      service: "SMS",
      nowMs: Date.now() - 60_000,
    });
    queue();
    const pass = drain();
    await Bun.sleep(5);
    state.clearOutbox(KEY);
    await pass;
    expect(sent).toEqual(["Theirs."]);
  });
});

describe("a queued retry", () => {
  const RETRY = "[Retry 1/3] A prior turn from the person did not complete.\nPick it up.";

  async function fireBehind(before: () => void) {
    const at = Date.now() - 10_000;
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: null,
      chatGuid: GUID,
      isGroup: 0,
      lastInboundMs: at,
      lastOutboundMs: at - 1_000,
    });
    const job = crons.create({
      sessionKey: KEY,
      systemEvent: RETRY,
      schedule: { kind: "once", atMs: Date.now() - 1 },
    });
    crons.claimFire(job, Date.now());
    const locks = new SessionLocks();
    let asked = 0;
    const unused = {} as never;
    const turn = locks.withLock(KEY, async () => {
      await Bun.sleep(20);
      before();
    });
    await Promise.all([
      turn,
      fireJob(job, {
        config: config(),
        state,
        echoes: { recordSent: () => {} } as never,
        alert: { notify: async () => {} } as never,
        locks,
        crons,
        ghostPrefs: unused,
        recentThread: () => ({ participants: [], lines: [] }),
        run: async () => {
          asked++;
          return ended("KEEP_QUIET");
        },
        smsHistory: () => [],
      } as never),
    ]);
    return asked;
  }

  test("is dropped when the turn it waited behind was the answer", async () => {
    expect(await fireBehind(() => state.noteToolSend(KEY, Date.now()))).toBe(0);
  });

  test("runs when that turn was not", async () => {
    expect(await fireBehind(() => {})).toBe(1);
  });
});

describe("an event behind its retry mark", () => {
  test("is what it was: a relay keeps its depth", () => {
    const relayed = buildRelayEnvelope({
      originatorDisplayName: "Jordan Carter",
      message: "Dinner at seven?",
      additionalContext: null,
      depth: 2,
      targetIsGroup: false,
    });
    expect(parseInboundDepth(relayed)).toBe(2);
    expect(parseInboundDepth(`[Retry 1/3] ${relayed}`)).toBe(2);
    expect(withoutRetryMark(`[Retry 12/20] ${relayed}`)).toBe(relayed);
    expect(withoutRetryMark("Remind me to [Retry 1/3] it")).toBe("Remind me to [Retry 1/3] it");
  });
});

describe("the typing bubble", () => {
  test("stops with the turn, also with one that throws", async () => {
    const calls: string[] = [];
    // Stand-ins: the real ones talk to the running daemon.
    const start = spyOn(TypingSession.prototype, "start").mockImplementation(
      () => void calls.push("start"),
    );
    const stop = spyOn(TypingSession.prototype, "stop").mockImplementation(
      () => void calls.push("stop"),
    );
    try {
      const deps = depsFor(config({ auto_typing: true, liveness_typing_seconds: 1 }));
      const turn = handleBatch(
        "imessage:dm:+15550103004" as SessionKey,
        [message({ service: "iMessage", chatGuid: "any;-;+15550103004" })],
        deps,
        {
          run: async () => {
            throw new Error("it broke");
          },
        },
      );
      await turn.catch(() => {});
      expect(calls).toEqual(["stop"]);
      // The one that shows it after a second of silence is off as well.
      await Bun.sleep(1_100);
      expect(calls).toEqual(["stop"]);
    } finally {
      start.mockRestore();
      stop.mockRestore();
    }
  });
});
