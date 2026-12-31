/**
 * A scheduled job set to a fresh context (CronJob.context "fresh") runs in a
 * model session of its own: it is told so, it is shown the recent thread, it
 * leaves the conversation's session alone, and what it sent, read back from
 * chat.db, is told to the conversation's next turn, once.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "../src/claude/runner.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { freshFireBlock } from "../src/cron/fresh-notes.ts";
import { CronStore, FRESH_NOTES_KEPT } from "../src/cron/store.ts";
import type { JobContext } from "../src/cron/types.ts";
import type { ChatDb } from "../src/imessage/db.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { cronTools } from "../src/mcp/tools/cron.ts";
import type { runModel } from "../src/model/runner.ts";
import { FRESH_CONTEXT_NOTE, FRESH_CUT_OFF_NOTE, fireJob } from "../src/scheduler/fire.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";

const root = mkdtempSync(join(tmpdir(), "cron-fresh-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550105011";
const GUID = "any;-;+15550105011";
let n = 0;
let dataDir: string;
let crons: CronStore;
let state: StateStore;

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  crons = new CronStore(dataDir);
  state = new StateStore(dataDir);
  state.upsertSession({
    sessionKey: KEY,
    claudeSessionId: "the-conversation",
    chatGuid: GUID,
    isGroup: 0,
    lastInboundMs: Date.now(),
    lastOutboundMs: 0,
  });
});

type Run = typeof runModel;
type Ran = Awaited<ReturnType<Run>>;

/** chat.db as it stands: the bot's own messages, sent at the times given. */
function chatDbWith(sent: Array<{ text: string; atMs: number }>): ChatDb {
  const toNs = (ms: number) => (ms - 978_307_200_000) * 1_000_000;
  return {
    query: () => ({
      all: (_guid: string, fromNs: number, toNsArg: number) =>
        sent
          .map((m) => ({ from_me: 1, text: m.text, body: null, date: toNs(m.atMs) }))
          .filter((r) => r.date >= fromNs && r.date < toNsArg),
    }),
  } as unknown as ChatDb;
}

async function fire(
  context: JobContext,
  opts: { sms?: string; reply?: string; sends?: string[]; cutOff?: boolean; error?: string } = {},
) {
  const config = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
  });
  const key = opts.sms ?? KEY;
  if (opts.sms && !state.getSession(key))
    state.upsertSession({
      ...state.getSession(KEY)!,
      sessionKey: key,
      chatGuid: `sms:${key.split(":").pop()}`,
    });
  const job = crons.create({
    sessionKey: key,
    systemEvent: context === "fresh" ? "Morning weather due" : "Reminder: call the dentist",
    schedule: { kind: "once", atMs: Date.now() - 1_000 },
    context,
  });
  crons.claimFire(job, Date.now());
  const sent: Array<{ text: string; atMs: number }> = [];
  const seen: RunInput[] = [];
  const run: Run = async (input) => {
    seen.push(input);
    for (const text of opts.sends ?? []) sent.push({ text, atMs: Date.now() });
    if (opts.error) return { ok: false, error: opts.error } as unknown as Ran;
    return {
      ok: true,
      reply: opts.reply ?? "",
      claudeSessionId: context === "fresh" ? "a-fresh-one" : "the-conversation-2",
    } as unknown as Ran;
  };
  const unused = {} as never;
  await fireJob(
    job,
    {
      config,
      state,
      echoes: unused,
      alert: { notify: async () => {} } as never,
      locks: new SessionLocks(),
      crons,
      ghostPrefs: unused,
      recentThread: () => ({
        participants: [],
        lines: ["Sam · Fri 9:01 AM: are we still on for today?"],
      }),
      run,
      chatDb: chatDbWith(opts.sms ? [] : sent),

      smsHistory: (id) => {
        if (id !== key.split(":").pop()) return [];
        return [
          { text: "earlier send", timestampMs: 0, fromMe: true },
          { text: "question", timestampMs: Date.now(), fromMe: false },
          ...sent.map((s) => ({ text: s.text, timestampMs: s.atMs, fromMe: true })),
        ] as import("../src/imessage/history.ts").HistoryLine[];
      },
    },
    { cutOff: opts.cutOff },
  );
  return { job, input: seen[0]! };
}

describe("a fresh job's run", () => {
  test("runs in its own session, told so, with the recent thread, and leaves the conversation's alone", async () => {
    const { input } = await fire("fresh", { sends: ["Sunny, 54 and clear today."] });
    expect(input.ownSession).toBe(true);
    expect(input.envelope).toContain(FRESH_CONTEXT_NOTE);
    expect(input.envelope).toContain("Recent thread");
    expect(input.envelope).toContain("are we still on for today?");
    expect(state.getSession(KEY)?.claudeSessionId).toBe("the-conversation");
  });

  test("a conversation job resumes the conversation and keeps what it became", async () => {
    const { input } = await fire("conversation");
    expect(input.ownSession).toBeUndefined();
    expect(input.envelope).not.toContain(FRESH_CONTEXT_NOTE);
    expect(state.getSession(KEY)?.claudeSessionId).toBe("the-conversation-2");
  });

  test("one cut off by a restart is told its work is not in front of it", async () => {
    const { input } = await fire("fresh", { cutOff: true });
    expect(input.envelope).toContain(FRESH_CUT_OFF_NOTE);
  });

  test("a retry of a fresh job is fresh too", async () => {
    await fire("fresh", { error: "claude exited without result" });
    const retry = crons.listActive(KEY).find((j) => j.systemEvent.startsWith("[Retry"));
    expect(retry?.context).toBe("fresh");
  });

  test("a fire on record for a replay keeps its context", () => {
    const job = crons.create({
      sessionKey: KEY,
      systemEvent: "Morning weather due",
      schedule: { kind: "once", atMs: Date.now() + 60_000 },
      context: "fresh",
    });
    crons.claimFire(job, Date.now());
    expect(crons.firesInFlight()[0]?.job.context).toBe("fresh");
  });
});

describe("what a fresh job sent reaches the conversation", () => {
  for (const sms of ["sms:dm:+15550100001", "sms:group:CH12345"]) {
    test(`a fresh send on ${sms} reaches only the next ordinary turn`, async () => {
      await fire("fresh", { sms, sends: ["The forecast is sunny."] });
      const { input } = await fire("conversation", { sms });
      expect(input.envelope).toContain("The forecast is sunny.");
      expect(input.envelope).not.toContain("earlier send");
      expect(input.envelope).not.toContain("question");
      expect((await fire("conversation", { sms })).input.envelope).not.toContain(
        "The forecast is sunny.",
      );
    });
  }

  test("at its next turn, once, from what chat.db shows was sent", async () => {
    await fire("fresh", { sends: ["Sunny, 54 and clear today."] });
    const { input } = await fire("conversation");
    expect(input.envelope).toContain("Sunny, 54 and clear today.");
    expect(input.envelope).toContain('job "Morning weather due"');
    expect(input.envelope.indexOf("Sunny")).toBeLessThan(
      input.envelope.indexOf("[Scheduled event"),
    );
    const { input: later } = await fire("conversation");
    expect(later.envelope).not.toContain("Sunny");
  });

  test("a fresh job that sent nothing is not mentioned", async () => {
    await fire("fresh");
    const { input } = await fire("conversation");
    expect(input.envelope).not.toContain("fresh context");
  });

  test("a fresh job is not told of another fresh job", async () => {
    await fire("fresh", { sends: ["Sunny, 54 and clear today."] });
    const { input } = await fire("fresh");
    expect(input.envelope).not.toContain("Sunny");
    // ...and the conversation still is.
    expect(freshFireBlock(crons, KEY)).toContain("Sunny");
  });

  test("many fires are held to the block's size, the newest kept", () => {
    for (let i = 1; i <= 20; i++) {
      crons.noteFreshFire(KEY, {
        jobId: `job-${i}`,
        event: `Job number ${i}`,
        startedMs: Date.now() - (21 - i) * 60_000,
        endedMs: Date.now() - (21 - i) * 60_000 + 5_000,
        sends: [`send ${i} ${"x".repeat(200)}`],
      });
    }
    const block = freshFireBlock(crons, KEY)!;
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1_500);
    expect(block).toContain("send 20 ");
    expect(block).not.toContain("send 1 ");
    expect(block).toMatch(/\(\d+ more not shown\)$/);
    expect(freshFireBlock(crons, KEY)).toBeNull();
  });
});

describe("the job's context in the store", () => {
  test("a job is the conversation's unless set fresh, and can be changed", () => {
    const job = crons.create({
      sessionKey: KEY,
      systemEvent: "Reminder: stand up",
      schedule: { kind: "cron", expr: "0 9 * * *" },
    });
    expect(crons.get(job.id)?.context).toBe("conversation");
    crons.update(job.id, { context: "fresh" });
    expect(crons.get(job.id)?.context).toBe("fresh");
    crons.update(job.id, { systemEvent: "Reminder: stand up straight" });
    expect(crons.get(job.id)?.context).toBe("fresh");
  });
});

describe("every turn of the conversation's own session is told", () => {
  test("an inbound turn on its first pass, and a proactive fire", () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");
    expect(read("src/channels/turn/envelope.ts")).toContain(
      "const freshFires = iter === 0 ? freshFireBlock(deps.crons, key) : null;",
    );
    expect(read("src/ghost/fire.ts")).toContain(
      "const freshFires = freshFireBlock(crons, sessionKey);",
    );
  });
});

describe("the reminder tools", () => {
  test("a job can be set fresh, is listed so, and can be moved back", async () => {
    const ctx = { sessionKey: KEY, cron: crons } as unknown as ToolContext;
    const tools = cronTools(ctx);
    const call = async (name: string, args: Record<string, unknown>) => {
      const t = tools.find((d) => d.name === name)!;
      const r = await t.handler(t.inputSchema.parse(args));
      return String(r.content[0]!.text);
    };
    const set = await call("schedule_reminder", {
      when: "0 7 * * *",
      event: "Morning weather due",
      context: "fresh",
    });
    expect(set).toContain("context: fresh");
    const id = /id=(\S+)/.exec(set)![1]!;
    expect(crons.get(id)?.context).toBe("fresh");
    expect(await call("list_reminders", {})).toContain("context=fresh");
    await call("update_reminder", { id, context: "conversation" });
    expect(crons.get(id)?.context).toBe("conversation");
    const plain = await call("schedule_reminder", { when: "in 5 minutes", event: "Stand up" });
    const plainId = /id=(\S+)/.exec(plain)![1]!;
    expect(crons.get(plainId)?.context).toBe("conversation");
  });
});

describe("the notes do not grow without end", () => {
  test("a fresh fire that sent nothing leaves no note", async () => {
    await fire("fresh");
    expect(crons.takeFreshFireNotes(KEY).notes).toEqual([]);
  });

  test("a session nobody takes from keeps only its newest notes", () => {
    for (let i = 1; i <= FRESH_NOTES_KEPT + 30; i++) {
      crons.noteFreshFire(KEY, {
        jobId: `job-${i}`,
        event: `Job number ${i}`,
        startedMs: i,
        endedMs: i + 1,
        sends: [`send ${i}`],
      });
    }
    const { notes, dropped } = crons.takeFreshFireNotes(KEY, FRESH_NOTES_KEPT + 30);
    expect(notes.length + dropped).toBe(FRESH_NOTES_KEPT);
    expect(notes.at(-1)?.jobId).toBe(`job-${FRESH_NOTES_KEPT + 30}`);
  });
});
