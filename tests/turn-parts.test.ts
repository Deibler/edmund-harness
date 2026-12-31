/**
 * What the parts of a turn hand each other (channels/turn/), run as whole
 * turns with only the model and the wire stood in for.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSmsDeliverer, setWebsiteDeliverer } from "../src/channels/deliver.ts";
import type { Deps } from "../src/channels/deps.ts";
import { toPendingEntry, writePending } from "../src/channels/session-queue.ts";
import { type TurnOpts, handleBatch } from "../src/channels/turn.ts";
import type { RunInput } from "../src/claude/runner.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { GUEST_RATE_LIMIT } from "../src/guests/access.ts";
import { GuestStore } from "../src/guests/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { webRowId } from "../src/webchat/session.ts";

const root = mkdtempSync(join(tmpdir(), "turn-parts-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HANDLE = "+15550103011";
const KEY = `sms:dm:${HANDLE}` as SessionKey;

let n = 0;
let dataDir: string;
let state: StateStore;
let crons: CronStore;
let queued: InboundMessage[];
/** Where each reply went. */
let sent: Array<[where: "text" | "website", text: string]>;

beforeEach(() => {
  dataDir = join(root, `d${n++}`);
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  queued = [];
  sent = [];
  setSmsDeliverer((async ({ text }: { text: string }) => {
    sent.push(["text", text]);
    return { sent: 1, sentChunks: [text], errors: [], silenced: false };
  }) as never);
  setWebsiteDeliverer((_key, text) => void sent.push(["website", text]));
});
afterEach(() => {
  setSmsDeliverer(null);
  setWebsiteDeliverer(null);
  crons.close();
  state.close();
});

const message = (over: Partial<InboundMessage> = {}): InboundMessage => ({
  rowId: 1,
  msgGuid: "G1",
  fromMe: false,
  // Nobody named: a person's file would be made in the real persona folder.
  fromHandle: "",
  chatIdentifier: HANDLE,
  chatGuid: `sms:${HANDLE}`,
  isGroup: false,
  service: "SMS",
  timestampMs: Date.now() - 5_000,
  attachments: [],
  attachmentTranscripts: {},
  text: "Use Wednesday",
  replyToGuid: null,
  ...over,
});

const depsFor = (over: Partial<Deps> = {}, settings: Record<string, unknown> = {}): Deps =>
  ({
    config: ConfigSchema.parse({
      paths: { data_dir: dataDir },
      self: { handles: [] },
      identity: {},
      allowlist: {},
      announcements: { enabled: false },
      behavior: { auto_typing: false },
      ...settings,
    }),
    state,
    crons,
    contacts: { label: () => null, displayName: () => null },
    echoes: { recordSent: () => {} },
    activeSessions: new Set(),
    turnControllers: new Map(),
    chatDb: { query: () => ({ all: () => [], get: () => null }) },
    sms: { history: () => [] },
    alert: { notify: async () => {} },
    pipeline: { enqueue: (_: string, m: InboundMessage) => queued.push(m) },
    ...over,
  }) as never;

type Run = NonNullable<TurnOpts["run"]>;
const replying = (reply: string): Run => {
  return async () => ({ ok: true, backend: "claude", reply, claudeSessionId: "s" });
};
/** A message that is still owed an answer, as the daemon keeps it. */
const owe = (m: InboundMessage) =>
  state.writeInboundAck(m.rowId, KEY, JSON.stringify(toPendingEntry(m)));

describe("a turn", () => {
  test("of a guest is run as a guest's", async () => {
    const guests = new GuestStore(dataDir);
    guests.recordVouches([HANDLE], "any;+;group");
    const seen: RunInput[] = [];
    const run: Run = async (input) => {
      seen.push(input);
      return { ok: true, backend: "claude", reply: "Hello.", claudeSessionId: "s" };
    };
    const settings = { allowlist: { dm: ["+15550103012"] }, guest_access: { enabled: true } };
    await handleBatch(KEY, [message({ fromHandle: HANDLE })], depsFor({ guests }, settings), {
      run,
    });
    expect(seen.map((input) => input.guest?.tier)).toEqual(["vouched"]);

    // Let go meanwhile: no answer, and nothing left to answer.
    const off = { ...settings, guest_access: { enabled: false } };
    owe(message({ rowId: 2 }));
    await handleBatch(KEY, [message({ rowId: 2, fromHandle: HANDLE })], depsFor({ guests }, off), {
      run,
    });
    expect(seen).toHaveLength(1);
    expect(state.listInboundAcks()).toEqual([]);
    guests.close();
  });

  test("of a guest that waited behind a queued reply is counted once, and is let in at the limit", async () => {
    const guests = new GuestStore(dataDir);
    guests.recordVouches([HANDLE], "any;+;group");
    // This message is the last one the window has room for.
    for (let i = 1; i < GUEST_RATE_LIMIT; i++)
      guests.recordGuestMessage(HANDLE, null, "2026-12-31", Date.now(), `earlier-${i}`);
    state.putOutbox({
      sessionKey: KEY,
      replyText: "The one from before.",
      chatGuid: `sms:${HANDLE}`,
      isGroup: 0,
      service: "SMS",
      nowMs: Date.now() - 60_000,
    });
    const settings = { allowlist: { dm: ["+15550103012"] }, guest_access: { enabled: true } };
    const deps = depsFor({ guests }, settings);
    await handleBatch(KEY, [message({ fromHandle: HANDLE })], deps, { run: replying("Hello.") });
    expect(sent).toEqual([["text", "The one from before."]]);
    expect(queued).toHaveLength(1);

    await handleBatch(KEY, queued.splice(0), deps, { run: replying("Hello.") });
    expect(sent.map(([, text]) => text)).toEqual(["The one from before.", "Hello."]);
    expect(guests.countRecentMessages(HANDLE, 0)).toBe(GUEST_RATE_LIMIT);
    guests.close();
  });

  test("that was interrupted leaves nothing owed, and one that threw does", async () => {
    owe(message());
    const deps = depsFor();
    const stopped: Run = async () => {
      deps.turnControllers.get(KEY)?.abort("stop");
      return { ok: false, backend: "claude", error: "aborted" };
    };
    await handleBatch(KEY, [message()], deps, { run: stopped });
    expect(state.listInboundAcks()).toEqual([]);
    expect(crons.listActive(KEY)).toEqual([]);

    owe(message());
    const broken: Run = () => Promise.reject(new Error("not one we know"));
    await expect(handleBatch(KEY, [message()], depsFor(), { run: broken })).rejects.toThrow();
    expect(state.listInboundAcks()).toHaveLength(1);
  });

  test("without words settles what an earlier failure had queued", async () => {
    crons.create({
      sessionKey: KEY,
      systemEvent: "[Retry 1/3] A prior turn from Sam did not complete.",
      schedule: { kind: "once", atMs: Date.now() + 60_000 },
    });
    await handleBatch(KEY, [message()], depsFor(), { run: replying("") });
    expect(crons.listActive(KEY)).toEqual([]);
    expect(sent).toEqual([]);
    expect(state.getSession(KEY)?.lastOutboundMs).toBeGreaterThan(0);
  });

  test("tried again after a failed revision says so", async () => {
    let envelope = "";
    const run: Run = async (input) => {
      envelope = input.envelope;
      return { ok: true, backend: "claude", reply: "Thursday.", claudeSessionId: "s" };
    };
    await handleBatch(KEY, [message({ retryingDraft: "original" })], depsFor(), { run });
    expect(envelope).toContain("revision failed before the draft was sent");
  });
});

describe("a follow-up while the model was at work", () => {
  const web = message({ service: "Web", rowId: webRowId(), msgGuid: "W1", text: "On the site" });
  const text = message({ rowId: 7, msgGuid: "G7", text: "Unrelated, by text" });
  const answering = (first: string, second: string): Run => {
    let runs = 0;
    return async () => {
      if (runs++ === 0) writePending(KEY, text, dataDir);
      const reply = runs === 1 ? first : second;
      return { ok: true, backend: "claude", reply, claudeSessionId: "s" };
    };
  };

  test("by text takes a reply begun on the website to where it was texted", async () => {
    await handleBatch(KEY, [web], depsFor(), { run: answering("Draft.", "Both at once.") });
    expect(sent).toEqual([["text", "Both at once."]]);
  });

  test("that changes nothing leaves the draft where it was asked, and gets its own turn", async () => {
    await handleBatch(KEY, [web], depsFor(), { run: answering("Draft.", "KEEP_DRAFT") });
    expect(sent).toEqual([["website", "Draft."]]);
    expect(queued.map((m) => m.msgGuid)).toEqual(["G7"]);
  });

  test("of a reply that was only a mark still counts from that reply", async () => {
    const at = Date.now();
    const asked = message({ timestampMs: at - 3_600_000 });
    const later = message({ rowId: 9, msgGuid: "G9", text: "And Friday?", timestampMs: at });
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: "s",
      chatGuid: asked.chatGuid,
      isGroup: 0,
      lastInboundMs: at - 5 * 86_400_000,
      lastOutboundMs: at - 5 * 86_400_000,
    });
    const envelopes: string[] = [];
    const run: Run = async (input) => {
      envelopes.push(input.envelope);
      if (envelopes.length === 1) writePending(KEY, later, dataDir);
      const reply = envelopes.length === 1 ? "[thread]" : "Yes.";
      return { ok: true, backend: "claude", reply, claudeSessionId: "s" };
    };
    await handleBatch(KEY, [asked], depsFor(), { run });
    expect(envelopes).toHaveLength(2);
    expect(envelopes[1]).toContain("1h since last");
  });
});
