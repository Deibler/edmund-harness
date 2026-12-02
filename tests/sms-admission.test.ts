import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { createSmsChannel } from "../src/sms/channel.ts";
import {
  HELD_MAX_WAIT_MS,
  HELD_NOTICE_GAP_MS,
  HELD_QUIET_MS,
  dueHeldNotices,
} from "../src/sms/held.ts";
import type { HeldText } from "../src/sms/store.ts";

/**
 * Who may text the line, and what happens to a text from someone who may
 * not. The case this exists for: the assistant texted a person from the
 * line, she answered seven times over ten days, and every answer was
 * dropped because she was in nobody's address book.
 */

const OWN = "+15550100000";
const KNOWN = "+15551230001";
const STRANGER = "+15557770009";

type Enq = { key: string; msg: { text: string; fromHandle: string } };

function makeChannel(
  over: {
    sms?: Record<string, unknown>;
    known?: string[];
    dataDir?: string;
    names?: Record<string, string>;
  } = {},
) {
  const enqueued: Enq[] = [];
  const notices: string[] = [];
  const dataDir = over.dataDir ?? mkdtempSync(join(tmpdir(), "sms-admission-"));
  const known = over.known ?? [KNOWN];
  const channel = createSmsChannel({
    config: ConfigSchema.parse({
      self: { handles: [] },
      allowlist: {},
      identity: {},
      sms: { enabled: true, from: OWN, messaging_service_sid: "MGtest", ...over.sms },
    }),
    creds: { accountSid: "ACtest", keySid: "SKtest", keySecret: "secret" },
    pipeline: {
      enqueue: (key: string, msg: Enq["msg"]) => enqueued.push({ key, msg }),
    } as unknown as SessionPipeline,
    dataDir,
    ownNumber: OWN,
    isKnownSender: (h) => known.includes(h),
    describeSender: (h) => over.names?.[h] ?? null,
    notifyOperator: (text) => notices.push(text),
  });
  return { channel, enqueued, notices, dataDir };
}

/**
 * Every timer set while this is in place is collected and never run, so a
 * test can run one itself instead of waiting for it.
 */
function captureTimers(): { callbacks: (() => void)[]; restore: () => void } {
  const real = globalThis.setTimeout;
  const callbacks: (() => void)[] = [];
  globalThis.setTimeout = ((cb: () => void) => {
    callbacks.push(cb);
    // A real handle, already spent, so clearing it and unref both work.
    return real(() => {}, 0);
  }) as unknown as typeof setTimeout;
  return {
    callbacks,
    restore: () => {
      globalThis.setTimeout = real;
    },
  };
}

const realFetch = globalThis.fetch;
let sent: string[] = [];
beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ sid: `SM${sent.length}`, status: "queued" }), {
      status: 201,
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

let sidSeq = 0;
const dm = (author: string, body: string, conversationSid = "CHdmStranger") => ({
  ConversationSid: conversationSid,
  MessageSid: `IM${++sidSeq}`,
  Author: author,
  Body: body,
});

describe("a text from a number that is not admitted", () => {
  test("is held with its words, not answered and not dropped", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, "can you make the sky bluer in the photo I sent"));
    expect(enqueued.length).toBe(0);
    const held = channel.store.held(STRANGER);
    expect(held.length).toBe(1);
    expect(held[0]!.body).toBe("can you make the sky bluer in the photo I sent");
    expect(held[0]!.conversationSid).toBe("CHdmStranger");
    // Not in the transcript: nobody has agreed to talk to them yet.
    expect(channel.store.recentLines(STRANGER, 5).length).toBe(0);
    // And nothing was sent to the number.
    expect(sent.length).toBe(0);
    channel.stop();
  });

  test("a webhook retry is held once", async () => {
    const { channel } = makeChannel();
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    const params = dm(STRANGER, "hello?");
    await channel.onMessageAdded(params);
    await channel.onMessageAdded(params);
    expect(channel.store.held(STRANGER).length).toBe(1);
    channel.stop();
  });

  test("the operator is told once the sender goes quiet, with every text of the burst", async () => {
    const { channel, notices } = makeChannel({ names: { [STRANGER]: "Pat (+15557770009)" } });
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, ""));
    await channel.onMessageAdded(dm(STRANGER, ""));
    await channel.onMessageAdded(dm(STRANGER, "can you make the sky bluer in the photo I sent"));
    // Still mid-burst: nothing yet.
    channel.flushHeld(Date.now());
    expect(notices.length).toBe(0);

    channel.flushHeld(Date.now() + HELD_QUIET_MS + 1_000);
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("Pat (+15557770009)");
    expect(notices[0]).toContain("3 texts");
    expect(notices[0]).toContain('"can you make the sky bluer in the photo I sent"');
    expect(notices[0]).toContain("`sms_admit(handle)`");
    expect(notices[0]).toContain(STRANGER);

    // Told once: a later look says nothing new.
    channel.flushHeld(Date.now() + HELD_QUIET_MS + HELD_NOTICE_GAP_MS + 60_000);
    expect(notices.length).toBe(1);
    channel.stop();
  });

  test("a restart between the text and the report does not lose the report", async () => {
    const first = makeChannel();
    first.channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await first.channel.onMessageAdded(dm(STRANGER, "anyone there?"));
    expect(first.notices.length).toBe(0);
    first.channel.stop();
    first.channel.store.close();

    const second = makeChannel({ dataDir: first.dataDir });
    second.channel.flushHeld(Date.now() + HELD_QUIET_MS + 1_000);
    expect(second.notices.length).toBe(1);
    expect(second.notices[0]).toContain('"anyone there?"');
    second.channel.stop();
  });

  test("with nobody to tell, the report still counts as made and goes to the log", async () => {
    const { channel } = makeChannel();
    const bare = createSmsChannel({
      config: ConfigSchema.parse({
        self: { handles: [] },
        allowlist: {},
        identity: {},
        sms: { enabled: true, from: OWN, messaging_service_sid: "MGtest" },
      }),
      creds: { accountSid: "ACtest", keySid: "SKtest", keySecret: "secret" },
      pipeline: { enqueue: () => {} } as unknown as SessionPipeline,
      dataDir: mkdtempSync(join(tmpdir(), "sms-admission-bare-")),
      ownNumber: OWN,
    });
    bare.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await bare.onMessageAdded(dm(STRANGER, "hi"));
    bare.flushHeld(Date.now() + HELD_QUIET_MS + 1_000);
    expect(bare.store.held(STRANGER)[0]!.notifiedMs).not.toBeNull();
    bare.stop();
    channel.stop();
  });

  // The look runs from a timer, where a throw has no caller: it ends the
  // process. Found when a suite removed a channel's data folder and the look
  // armed at start failed whichever test was running five seconds later.
  test("the timer's look survives a store that cannot be read, and looks again", () => {
    const timers = captureTimers();
    try {
      const { channel } = makeChannel();
      const armedAtStart = timers.callbacks.splice(0);
      expect(armedAtStart.length).toBeGreaterThan(0);
      channel.store.held = () => {
        throw new Error("disk I/O error");
      };
      for (const look of armedAtStart) expect(look).not.toThrow();
      // Armed again: the texts are still in the store for a later look.
      expect(timers.callbacks.length).toBe(1);
      channel.stop();
    } finally {
      timers.restore();
    }
  });

  test("a stopped channel never reads the store again, and still holds a late text", async () => {
    const timers = captureTimers();
    try {
      const { channel } = makeChannel();
      channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
      const armedAtStart = timers.callbacks.splice(0);
      channel.stop();
      const held = channel.store.held.bind(channel.store);
      let reads = 0;
      channel.store.held = (handle?: string) => {
        reads++;
        return held(handle);
      };
      // A timer that was already firing, a look asked for, and a text that
      // was still on its way in when the channel stopped.
      for (const look of armedAtStart) look();
      channel.flushHeld(Date.now() + HELD_QUIET_MS + 1_000);
      await channel.onMessageAdded(dm(STRANGER, "are you still there"));
      expect(reads).toBe(0);
      expect(timers.callbacks.length).toBe(0);
      expect(held(STRANGER).length).toBe(1);
    } finally {
      timers.restore();
    }
  });
});

describe("who is admitted without being in the address book", () => {
  test("someone the assistant texted first: their reply reaches it", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.deliverer({
      chatGuid: `sms:${STRANGER}`,
      isGroup: false,
      text: "thinking of you",
    });
    expect(channel.store.admission(STRANGER)?.reason).toBe("texted-first");

    await channel.onMessageAdded(dm(STRANGER, "thank you, that means a lot"));
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]!.key).toBe(`sms:dm:${STRANGER}`);
    expect(channel.store.held(STRANGER).length).toBe(0);
    channel.stop();
  });

  test("a keyword answer the line sends by rule opens nothing", async () => {
    const { channel, enqueued } = makeChannel({ sms: { carrier_handles_keywords: false } });
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, "HELP"));
    // The HELP text was answered…
    expect(sent.length).toBe(1);
    // …and the stranger is still a stranger.
    expect(channel.store.admission(STRANGER)).toBeNull();
    await channel.onMessageAdded(dm(STRANGER, "so can I ask you something"));
    expect(enqueued.length).toBe(0);
    expect(channel.store.held(STRANGER).length).toBe(1);
    channel.stop();
  });

  test("someone in a group text with a person the operator knows", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHgrp", "group");
    channel.store.upsertGroup({
      conversationSid: "CHgrp",
      friendlyName: null,
      participants: [KNOWN, STRANGER],
    });
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, "what time is dinner on sunday"));
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]!.key).toBe(`sms:dm:${STRANGER}`);
    channel.stop();
  });

  test("a group text of strangers vouches for nobody", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHgrp", "group");
    channel.store.upsertGroup({
      conversationSid: "CHgrp",
      friendlyName: null,
      participants: ["+15557770008", STRANGER],
    });
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, "hello"));
    expect(enqueued.length).toBe(0);
    expect(channel.store.held(STRANGER).length).toBe(1);
    channel.stop();
  });

  test("the operator's word", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    channel.store.admit(STRANGER, "operator", "imessage:dm:+15550100001");
    await channel.onMessageAdded(dm(STRANGER, "hi"));
    expect(enqueued.length).toBe(1);
    channel.stop();
  });

  test("an explicit allowlist still decides alone", async () => {
    const { channel, enqueued } = makeChannel({ sms: { allowlist: ["+15559990000"] } });
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    channel.store.admit(STRANGER, "operator");
    await channel.onMessageAdded(dm(STRANGER, "hi"));
    expect(enqueued.length).toBe(0);
    channel.stop();
  });

  test("texts held before they were let in show in the history of their next one", async () => {
    const { channel, enqueued } = makeChannel();
    channel.store.registerConversation("CHdmStranger", "dm", STRANGER);
    await channel.onMessageAdded(dm(STRANGER, "first, while held"));
    await channel.onMessageAdded(dm(STRANGER, ""));
    expect(enqueued.length).toBe(0);

    channel.store.admit(STRANGER, "operator");
    await channel.onMessageAdded(dm(STRANGER, "second, after"));
    expect(enqueued.length).toBe(1);
    const lines = channel.store.recentLines(STRANGER, 10).map((l) => l.text);
    expect(lines).toContain("first, while held");
    expect(lines).toContain("[photo or other attachment]");
    expect(lines).toContain("second, after");
    expect(channel.store.held(STRANGER).length).toBe(0);
    channel.stop();
  });
});

describe("when a held text is reported", () => {
  const T0 = 1_800_000_000_000;
  const held = (handle: string, atMs: number, notifiedMs: number | null = null): HeldText => ({
    messageSid: `IM${handle}${atMs}`,
    conversationSid: "CHx",
    handle,
    body: "x",
    atMs,
    notifiedMs,
  });

  test("not while the sender is still typing, and then all at once", () => {
    const rows = [held("+1", T0), held("+1", T0 + 60_000)];
    const early = dueHeldNotices(rows, T0 + 61_000, 0);
    expect(early.due.length).toBe(0);
    expect(early.nextCheckMs).toBe(T0 + 60_000 + HELD_QUIET_MS);
    const later = dueHeldNotices(rows, T0 + 60_000 + HELD_QUIET_MS, 0);
    expect(later.due.length).toBe(1);
    expect(later.due[0]!.length).toBe(2);
  });

  test("a sender who never stops is reported anyway", () => {
    const rows = Array.from({ length: 12 }, (_, i) => held("+1", T0 + i * 30_000));
    const now = T0 + HELD_MAX_WAIT_MS;
    expect(dueHeldNotices(rows, now, 0).due.length).toBe(1);
  });

  test("reports are spaced, and one carries every sender that is ready", () => {
    const rows = [held("+1", T0), held("+2", T0 + 1_000)];
    const now = T0 + HELD_QUIET_MS + 5_000;
    const blocked = dueHeldNotices(rows, now, now - 60_000);
    expect(blocked.due.length).toBe(0);
    expect(blocked.nextCheckMs).toBe(now - 60_000 + HELD_NOTICE_GAP_MS);
    const open = dueHeldNotices(rows, now, 0);
    expect(open.due.length).toBe(2);
  });

  test("a run of unknown numbers is capped per report and the rest wait their turn", () => {
    const rows = Array.from({ length: 9 }, (_, i) => held(`+${i}`, T0 + i));
    const now = T0 + HELD_QUIET_MS + 1_000;
    const r = dueHeldNotices(rows, now, 0);
    expect(r.due.length).toBe(5);
    expect(r.nextCheckMs).toBe(now + HELD_NOTICE_GAP_MS);
  });

  test("what was already reported is not reported again, and nothing waiting means no timer", () => {
    const r = dueHeldNotices([held("+1", T0, T0 + 100_000)], T0 + 10 * 3_600_000, T0 + 100_000);
    expect(r.due.length).toBe(0);
    expect(r.nextCheckMs).toBeNull();
  });
});
