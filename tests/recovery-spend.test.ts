/**
 * What a recovery turn costs is booked as its own. The ledger books a turn as
 * the rise since the last total it saw of the model session, so a run it never
 * heard of was found on the conversation's next turn.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSmsDeliverer } from "../src/channels/deliver.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { getGuestStore } from "../src/guests/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { type RecoveryDeps, runRecoveryTurn } from "../src/recovery/turn.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { getSpendLedger, resumedRunSpend } from "../src/spend/ledger.ts";

const GUEST = "+15550103021";
const FRIEND = "+15550103022";
const dataDir = mkdtempSync(join(tmpdir(), "recovery-spend-"));
const state = new StateStore(dataDir);
const sent: string[] = [];

beforeAll(() => {
  setSmsDeliverer((async ({ text }: { text: string }) => {
    sent.push(text);
    return { sent: 1, sentChunks: [text], errors: [], silenced: false };
  }) as never);
});
afterAll(() => {
  setSmsDeliverer(null);
  state.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const config = ConfigSchema.parse({
  paths: { data_dir: dataDir },
  self: { handles: [] },
  identity: {},
  allowlist: { dm: [FRIEND] },
  guest_access: { enabled: true },
  guest_campaigns: [{ key: "opensesame2026", label: "Test", context: "campaigns/example.md" }],
});

type Run = Awaited<ReturnType<NonNullable<RecoveryDeps["run"]>>>;
const recover = (handle: string, run: Run) =>
  runRecoveryTurn(
    `sms:dm:${handle}` as SessionKey,
    {
      errorClass: "unknown",
      healed: false,
      rawError: null,
      unanswered: [
        {
          rowId: 1,
          msgGuid: `g-${handle}`,
          chatGuid: `sms:${handle}`,
          fromHandle: handle,
          text: "are you there",
          timestampMs: Date.now() - 5_000,
          service: "SMS",
          attachments: [],
        } as unknown as InboundMessage,
      ],
      nowMs: Date.now(),
    },
    {
      config,
      state,
      chatDb: {} as never,
      echoes: new EchoCache(),
      locks: new SessionLocks(),
      run: async () => run,
    },
  );
const booked = (handle: string) =>
  getSpendLedger(dataDir)
    .recent(10)
    .filter((r) => r.sessionKey === `sms:dm:${handle}` && r.subsystem !== "turn")
    .map((r) => [r.subsystem, r.costUsd]);

describe("a recovery turn", () => {
  const thread = (totalCostUsd: number) => ({
    ok: true as const,
    backend: "claude" as const,
    reply: "[thread] Here now.",
    claudeSessionId: "thread-1",
    totalCostUsd,
    contextTokens: 1_000,
  });

  test("books its own cost, and the next turn books only its own", async () => {
    const key = `sms:dm:${FRIEND}`;
    const next = (total: number) =>
      getSpendLedger(dataDir).record({
        sessionKey: key,
        subsystem: "turn",
        ...resumedRunSpend(thread(total)),
      });
    expect(next(1)).toBe(1);
    expect(await recover(FRIEND, thread(4) as never)).toMatchObject({ ok: true, sent: 1 });
    expect(booked(FRIEND)).toEqual([["recovery", 3]]);
    expect(next(4.5)).toBe(0.5);
    // And there is no message here to thread a reply under.
    expect(sent).toEqual(["Here now."]);
  });

  test("of a guest counts against their campaign's budget", async () => {
    getGuestStore(dataDir).activate(GUEST, "opensesame2026");
    await recover(GUEST, { ...thread(2), claudeSessionId: "thread-2" } as never);
    expect(booked(GUEST)).toEqual([["guest:opensesame2026", 2]]);
  });

  test("that failed is on record too", async () => {
    await recover(FRIEND, { ok: false, backend: "claude", error: "overloaded" } as never);
    expect(booked(FRIEND)).toContainEqual(["recovery", null]);
  });
});
