/**
 * Schedules and data triggers that start an agent in place of a turn of
 * their conversation (agents/handoff.ts): the handoff survives the stores,
 * a trigger fires its agent's task, a fired job starts the agent, and a job
 * whose agent cannot start is handed to the conversation instead.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineRefusal, handoffTask } from "../src/agents/handoff.ts";
import { AgentStore } from "../src/agents/store.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { CronJob } from "../src/cron/types.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { prepareHandoff } from "../src/mcp/tools/agent-handoff.ts";
import type { runModel } from "../src/model/runner.ts";
import { agentNotStartedNote, fireJob, scheduledAgentTask } from "../src/scheduler/fire.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { DataTriggerStore } from "../src/triggers/store.ts";
import { DataTriggerWatcher, buildAgentFireEvent } from "../src/triggers/watcher.ts";
import { parseHandoff } from "../src/util/agent-handoff.ts";

const root = mkdtempSync(join(tmpdir(), "agent-handoff-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550108011";
const GROK = { engine: "grok-cli", brief: "You are a worker for Edmund." };
let n = 0;
let dataDir: string;

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
});

function configFor(dir: string) {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dir },
  });
}

describe("the stored handoff", () => {
  test("parses what was written and rejects anything else", () => {
    expect(parseHandoff(JSON.stringify(GROK))).toEqual(GROK);
    expect(parseHandoff(JSON.stringify({ engine: "model" }))).toEqual({ engine: "model" });
    expect(parseHandoff(null)).toBeNull();
    expect(parseHandoff("")).toBeNull();
    expect(parseHandoff("{not json")).toBeNull();
    expect(parseHandoff(JSON.stringify({ brief: "no engine" }))).toBeNull();
  });

  test("a job keeps its agent, and update can add or take it away", () => {
    const crons = new CronStore(dataDir);
    try {
      const plain = crons.create({
        sessionKey: KEY,
        systemEvent: "make the morning card",
        schedule: { kind: "once", atMs: Date.now() + 60_000 },
      });
      expect(crons.get(plain.id)?.agent ?? null).toBeNull();

      const job = crons.create({
        sessionKey: KEY,
        systemEvent: "make the morning card",
        schedule: { kind: "once", atMs: Date.now() + 60_000 },
        agent: GROK,
      });
      expect(crons.get(job.id)?.agent).toEqual(GROK);

      crons.update(job.id, { agent: null });
      expect(crons.get(job.id)?.agent ?? null).toBeNull();
      crons.update(plain.id, { agent: { engine: "model" } });
      expect(crons.get(plain.id)?.agent).toEqual({ engine: "model" });
    } finally {
      crons.close();
    }
  });

  test("a trigger keeps its agent", () => {
    const store = new DataTriggerStore(dataDir);
    try {
      const t = store.create({
        sessionKey: KEY,
        name: "new release",
        brief: "make a poster of it",
        source: { kind: "url", url: "https://example.test/feed" },
        predicate: "return true;",
        oneShot: true,
        checkIntervalMs: 60_000,
        cooldownMs: 0,
        expiresMs: null,
        agent: GROK,
      });
      expect(store.get(t.id)?.agent).toEqual(GROK);
      const plain = store.create({
        sessionKey: KEY,
        name: "plain",
        brief: "tell them",
        source: { kind: "url", url: "https://example.test/feed" },
        predicate: "return true;",
        oneShot: true,
        checkIntervalMs: 60_000,
        cooldownMs: 0,
        expiresMs: null,
      });
      expect(store.get(plain.id)?.agent).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("a trigger with an agent", () => {
  test("fires the agent's task and passes the agent on", async () => {
    const store = new DataTriggerStore(dataDir);
    const fired: Array<{ event: string; agent: unknown }> = [];
    try {
      store.create({
        sessionKey: KEY,
        name: "release watch",
        brief: "make a poster of the new release",
        source: { kind: "url", url: "https://example.test/feed" },
        predicate: "return { fire: true, summary: 'v2 is out' };",
        oneShot: true,
        checkIntervalMs: 0,
        cooldownMs: 0,
        expiresMs: null,
        agent: GROK,
      });
      const w = new DataTriggerWatcher({
        store,
        intervalMs: 999_999,
        probe: async () => ({}),
        fire: (_key, event, agent) => fired.push({ event, agent }),
      });
      await w.tick(1_000_000);
      expect(fired).toHaveLength(1);
      expect(fired[0]?.agent).toEqual(GROK);
      expect(fired[0]?.event).toContain("make a poster of the new release");
      expect(fired[0]?.event).toContain("v2 is out");
      expect(fired[0]?.event).toContain("report to Edmund");
    } finally {
      store.close();
    }
  });

  test("its event says whether the watch is done", () => {
    const t = {
      id: "trg_1",
      name: "w",
      brief: "b",
    } as Parameters<typeof buildAgentFireEvent>[0];
    expect(buildAgentFireEvent(t, "s", "done")).toContain("now done");
    expect(buildAgentFireEvent(t, "s", "armed")).toContain("stays armed");
  });
});

describe("the agent's task", () => {
  test("a model agent's brief goes with the task; an engine's is its rules", () => {
    expect(handoffTask({ engine: "model", brief: "read skills x" }, "do it")).toBe(
      "do it\n\nread skills x",
    );
    expect(handoffTask(GROK, "do it")).toBe("do it");
  });

  test("says whether the job recurs", () => {
    const base = { id: "job_1", systemEvent: "make it" } as CronJob;
    expect(
      scheduledAgentTask({ ...base, schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" } }),
    ).toContain("runs on a schedule (0 8 * * *, UTC)");
    expect(scheduledAgentTask({ ...base, schedule: { kind: "once", atMs: 1 } })).toContain(
      "scheduled to run now",
    );
  });
});

describe("refusals", () => {
  test("an engine that is not installed or is switched off", async () => {
    const store = new AgentStore(dataDir);
    try {
      expect(await engineRefusal(configFor(dataDir), store, "model")).toBeNull();
      expect(await engineRefusal(configFor(dataDir), store, "no-such-engine")).toContain(
        "not available",
      );
    } finally {
      store.close();
    }
  });

  test("prepareHandoff refuses a guest chat and an unknown engine", async () => {
    const ctx = {
      config: configFor(dataDir),
      sessionKey: KEY,
      sandboxPath: join(root, "sandbox", "x"),
    } as unknown as ToolContext;
    const guest = await prepareHandoff({ ...ctx, guestTier: "guest" } as ToolContext, {
      engine: "model",
    });
    expect(guest.ok).toBe(false);
    const unknown = await prepareHandoff(ctx, { engine: "no-such-engine" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reply).toContain('"model"');
    const model = await prepareHandoff(ctx, { engine: "model" });
    expect(model).toEqual({ ok: true, handoff: { engine: "model" } });
  });
});

describe("a fired job with an agent", () => {
  let crons: CronStore;
  let state: StateStore;

  beforeEach(() => {
    crons = new CronStore(dataDir);
    state = new StateStore(dataDir);
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: null,
      chatGuid: "any;-;+15550108011",
      isGroup: 0,
      lastInboundMs: 0,
      lastOutboundMs: 0,
    });
  });
  afterEach(() => {
    crons.close();
  });

  async function fire(dispatch: (task: string) => { ok: true } | { ok: false; why: string }) {
    const job = crons.create({
      sessionKey: KEY,
      systemEvent: "make the morning card",
      schedule: { kind: "once", atMs: Date.now() + 60_000 },
      agent: GROK,
    });
    crons.claimFire(job, Date.now());
    const turns: string[] = [];
    const dispatched: string[] = [];
    const run = (async (...args: unknown[]) => {
      turns.push(JSON.stringify(args));
      return { ok: true, reply: "", claudeSessionId: "s" };
    }) as unknown as typeof runModel;
    await fireJob(job, {
      config: configFor(dataDir),
      state,
      echoes: new EchoCache(),
      alert: { notify: async () => {} } as never,
      locks: new SessionLocks(),
      crons,
      ghostPrefs: {} as never,
      recentThread: () => ({ participants: [], lines: [] }),
      run,
      dispatchAgent: async (args) => {
        dispatched.push(args.task);
        expect(args.handoff).toEqual(GROK);
        const r = dispatch(args.task);
        return r.ok ? { ok: true, agent: {} as never } : r;
      },
    });
    return { turns, dispatched };
  }

  test("starts the agent and does not wake the conversation", async () => {
    const { turns, dispatched } = await fire(() => ({ ok: true }));
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toContain("make the morning card");
    expect(turns).toHaveLength(0);
  });

  test("whose agent cannot start is handed to the conversation, saying why", async () => {
    const { turns, dispatched } = await fire(() => ({ ok: false, why: "grok is not logged in" }));
    expect(dispatched).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("make the morning card");
    expect(turns[0]).toContain("grok is not logged in");
  });

  test("the fallback note names the engine and the reason", () => {
    const note = agentNotStartedNote("grok-cli", "it is switched off");
    expect(note).toContain("grok-cli");
    expect(note).toContain("it is switched off");
  });
});
