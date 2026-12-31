/**
 * Every way a burst ends without leaving it owed has to say so, or the
 * recovery sweeper runs the same messages again.
 *
 * A chosen silence was the exit that did not: the live turn stamped the
 * session only when a reply went out or the reply was empty, so a literal
 * `KEEP_QUIET` left the chat looking unanswered. 23 of 27 recovery turns in
 * 16 days (to 2026-12-05) followed one, and 6 of them sent the message the
 * model had chosen not to send. The other exits here (recovery turn, inbound
 * retry, outbox drainer) had the same gap.
 *
 * "Owed" is the sweeper's own query, `listSessionsNeedingRecovery`.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { deliverySettles, settleBurst } from "../src/cron/retry-marker.ts";
import { CronStore } from "../src/cron/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import type { runModel } from "../src/model/runner.ts";
import { drainOutbox, resetDrainState } from "../src/recovery/outbox-drainer.ts";
import { runRecoveryTurn } from "../src/recovery/turn.ts";
import { fireJob } from "../src/scheduler/fire.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";

const root = mkdtempSync(join(tmpdir(), "settle-burst-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550107001" as SessionKey;
const GUID = "any;-;+15550107001";
const RETRY_EVENT = [
  "[Retry 1/3] A prior turn from the person did not complete.",
  "Pick up where it left off.",
].join("\n");

let n = 0;
let dataDir: string;
let crons: CronStore;
let state: StateStore;

/** A session whose last inbound arrived at `inboundMs` and was never answered. */
function owing(inboundMs: number) {
  state.upsertSession({
    sessionKey: KEY,
    claudeSessionId: null,
    chatGuid: GUID,
    isGroup: 0,
    lastInboundMs: inboundMs,
    lastOutboundMs: 0,
  });
}

const owed = () =>
  state.listSessionsNeedingRecovery(Date.now() + 60_000).some((s) => s.sessionKey === KEY);
const queuedRetries = () => crons.listActive(KEY).filter((j) => j.systemEvent.startsWith("[Retry"));

function queueRetry() {
  return crons.create({
    sessionKey: KEY,
    systemEvent: RETRY_EVENT,
    schedule: { kind: "once", atMs: Date.now() + 300_000 },
  });
}

function config() {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
  });
}

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  crons = new CronStore(dataDir);
  state = new StateStore(dataDir);
  resetDrainState();
});

describe("which deliveries settle a burst", () => {
  test.each([
    [{ sent: 1, silenced: false }, true, "a reply that went out"],
    [{ sent: 0, silenced: true }, true, "a chosen silence"],
    [{ sent: 0, silenced: false }, false, "a send that failed"],
  ])("%p → %p (%s)", (delivery, settles) => {
    expect(deliverySettles(delivery)).toBe(settles);
  });
});

describe("settleBurst", () => {
  test("stamps the session answered and cancels the retries queued for it", () => {
    owing(Date.now() - 5_000);
    queueRetry();
    settleBurst(state, crons, KEY);
    expect(owed()).toBe(false);
    expect(queuedRetries()).toEqual([]);
  });

  test("never moves the outbound stamp backwards", () => {
    owing(Date.now() - 5_000);
    const later = Date.now();
    settleBurst(state, crons, KEY, later);
    settleBurst(state, crons, KEY, later - 60_000);
    expect(state.getSession(KEY)?.lastOutboundMs).toBe(later);
  });

  test("keeps the retries for a message that came after the answer", () => {
    const failedAt = Date.now() - 60_000;
    owing(failedAt + 30_000);
    queueRetry();
    settleBurst(state, crons, KEY, failedAt);
    expect(owed()).toBe(true);
    expect(queuedRetries()).toHaveLength(1);
  });
});

describe("the outbox drainer", () => {
  const sent = mock(async () => ({ sent: 1, sentChunks: ["hi"], errors: [], silenced: false }));

  function queue(firstFailedMs: number) {
    state.putOutbox({
      sessionKey: KEY,
      replyText: "the reply that waited",
      chatGuid: GUID,
      isGroup: 0,
      service: "iMessage",
      nowMs: firstFailedMs,
    });
  }

  test("settles the burst its reply was written for", async () => {
    const failedAt = Date.now() - 60_000;
    owing(failedAt - 10_000);
    queue(failedAt);
    await drainOutbox({ state, config: config(), echoes: new EchoCache(), deliver: sent, crons });
    expect(state.getOutbox(KEY)).toBeNull();
    expect(owed()).toBe(false);
  });

  test("leaves a message that arrived while the reply waited still owed", async () => {
    const failedAt = Date.now() - 60_000;
    owing(failedAt + 20_000);
    queue(failedAt);
    await drainOutbox({ state, config: config(), echoes: new EchoCache(), deliver: sent, crons });
    expect(state.getOutbox(KEY)).toBeNull();
    expect(owed()).toBe(true);
  });
});

type Run = typeof runModel;
type Ran = Awaited<ReturnType<Run>>;
const replying =
  (reply: string): Run =>
  async () =>
    ({ ok: true, reply, claudeSessionId: "sess-1" }) as unknown as Ran;

async function fire(systemEvent: string, run: Run) {
  const job = crons.create({
    sessionKey: KEY,
    systemEvent,
    schedule: { kind: "once", atMs: Date.now() - 1_000 },
  });
  crons.claimFire(job, Date.now());
  const unused = {} as never;
  await fireJob(job, {
    config: config(),
    state,
    echoes: new EchoCache(),
    alert: { notify: async () => {} } as never,
    locks: new SessionLocks(),
    crons,
    ghostPrefs: unused,
    recentThread: () => ({ participants: [], lines: [] }),
    run,
  });
}

describe("an inbound-retry fire", () => {
  test("that ends in KEEP_QUIET settles the burst", async () => {
    owing(Date.now() - 5_000);
    await fire(RETRY_EVENT, replying("KEEP_QUIET"));
    expect(owed()).toBe(false);
  });

  test("that ends with no text settles the burst", async () => {
    owing(Date.now() - 5_000);
    await fire(RETRY_EVENT, replying(""));
    expect(owed()).toBe(false);
  });

  test("a reminder that ends in KEEP_QUIET answers nothing the person sent", async () => {
    owing(Date.now() - 5_000);
    await fire("Reminder: the oven is still on", replying("KEEP_QUIET"));
    expect(owed()).toBe(true);
  });
});

describe("a recovery turn", () => {
  const unanswered = (atMs: number): InboundMessage =>
    ({
      rowId: 41,
      guid: "row-guid-41",
      msgGuid: "row-guid-41",
      chatGuid: GUID,
      fromHandle: "+15550107001",
      text: "are you there",
      timestampMs: atMs,
      service: "iMessage",
      attachments: [],
    }) as unknown as InboundMessage;

  test("that ends in KEEP_QUIET settles the burst", async () => {
    const at = Date.now() - 5_000;
    owing(at);
    const res = await runRecoveryTurn(
      KEY,
      {
        errorClass: "unknown",
        healed: false,
        rawError: null,
        unanswered: [unanswered(at)],
        nowMs: Date.now(),
      },
      {
        config: config(),
        state,
        chatDb: {} as never,
        echoes: new EchoCache(),
        locks: new SessionLocks(),
        run: replying("KEEP_QUIET"),
      },
    );
    expect(res).toMatchObject({ ok: true, sent: 0, silenced: true });
    expect(owed()).toBe(false);
  });
});
