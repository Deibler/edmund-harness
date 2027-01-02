/**
 * A text is held for a second and a half in case more is coming, and a
 * conversation with no warm worker then waited for a process to load as well:
 * 84 of 234 turns with a person, 2026-12-31 to 2027-01-02. The process is
 * started while the text is held, which is worth something only if the turn
 * comes to the same prompt, tools and thread, and costs nothing only if the
 * start leaves nothing behind.
 *
 * The pipeline, the turn, the runner and the pool are the real ones. Stood in
 * for are the CLI, which answers with what it was sent, and the two places the
 * runner would write to outside this test's folder.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setWebsiteDeliverer } from "../src/channels/deliver.ts";
import { SessionPipeline } from "../src/channels/pipeline.ts";
import { prepareHeldTurn } from "../src/channels/prepare.ts";
import { handleBatch } from "../src/channels/turn.ts";
import { WorkerPool } from "../src/claude/pool.ts";
import * as sessionStore from "../src/claude/session-store.ts";
import {
  evictWarmWorker,
  getWorkerPoolStats,
  shutdownWorkerPool,
} from "../src/claude/warm-pool.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import * as access from "../src/guests/access.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import * as persona from "../src/model/persona.ts";
import * as runner from "../src/model/runner.ts";
import * as ensure from "../src/persona/ensure.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { WebChannel } from "../src/webchat/channel.ts";
import { until } from "./helpers/wait.ts";

const HANDLE = "+15550100078";
const KEY = `imessage:dm:${HANDLE}` as SessionKey;
const FIXTURE = join(import.meta.dir, "fixtures", "fake-claude-resume.ts");

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

/** A `claude` that answers with what it was sent, and a list of the ones started. */
function fakeCli(dir: string): () => string[] {
  const list = join(dir, "started");
  writeFileSync(list, "");
  writeFileSync(
    join(dir, "claude"),
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(list)}, process.pid + "\\n");\nawait import(${JSON.stringify(FIXTURE)});\n`,
    { mode: 0o755 },
  );
  return () => readFileSync(list, "utf8").split("\n").filter(Boolean);
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "started-ahead-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("a conversation with no warm worker", () => {
  let dir: string;
  let notes: string;
  let started: () => string[];
  let state: StateStore;
  let channel: WebChannel;
  let locks: SessionLocks;
  let deps: Parameters<typeof prepareHeldTurn>[2] & Parameters<typeof handleBatch>[2];

  beforeEach(async () => {
    await shutdownWorkerPool();
    dir = scratch();
    started = fakeCli(dir);
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    notes = "# Sam\n\n## Notes\n- Has a dog called Biscuit.\n";
    const spies = [
      spyOn(ensure, "ensurePersonFile").mockReturnValue(null),
      spyOn(sessionStore, "ensureSessionLink").mockImplementation(() => {}),
      spyOn(persona, "loadPersona").mockImplementation(
        () =>
          ({
            identity: "",
            soul: "",
            person: { path: join(dir, "sam.md"), body: notes },
          }) as never,
      ),
    ];
    state = new StateStore(dir);
    // A conversation that has been had before: its first message starts nothing early.
    state.upsertSession({
      ...{ sessionKey: KEY, chatGuid: `any;-;${HANDLE}`, claudeSessionId: "thread-one" },
      ...{ isGroup: 0, lastInboundMs: Date.now(), lastOutboundMs: Date.now() },
    } as Parameters<typeof state.upsertSession>[0]);
    locks = new SessionLocks();
    channel = new WebChannel({
      dataDir: dir,
      maxMessageChars: 1_000,
      admits: () => true,
      chatGuidFor: () => `any;-;${HANDLE}`,
      deliver: (key, msg) => pipeline.enqueue(key as SessionKey, msg),
      interrupt: () => false,
      presentable: (_key, text) => text,
    });
    setWebsiteDeliverer((key, markdown) => channel.reply(key, markdown));
    const nothing = { all: () => [], get: () => null };
    const config = ConfigSchema.parse({
      paths: { data_dir: dir },
      self: { handles: [] },
      identity: {},
      allowlist: { dm: [HANDLE] },
      security: { operator_handles: [HANDLE] },
      announcements: { enabled: false },
      behavior: { auto_typing: false },
      webchat: { enabled: true },
      claude: { pool: { enabled: true, max_workers: 2 } },
    });
    const crons = new CronStore(dir);
    deps = {
      config,
      state,
      crons,
      locks,
      contacts: {
        label: () => "Sam",
        displayName: () => "Sam",
        canon: (h: string) => h,
        allKnownHandles: () => [],
      },
      echoes: { recordSent: () => {} },
      activeSessions: new Set(),
      turnControllers: new Map(),
      chatDb: { query: () => nothing },
      alert: { notify: async () => {} },
      website: channel,
    } as never;
    const pipeline = new SessionPipeline({
      debounceMs: 150,
      handler: channel.track((key, batch) => handleBatch(key as SessionKey, batch, deps)) as never,
      onHeld: (key, held) => void prepareHeldTurn(key, held, deps),
      locks,
    });
    cleanup.push(async () => {
      await shutdownWorkerPool();
      process.env.PATH = path;
      for (const spy of spies) spy.mockRestore();
      setWebsiteDeliverer(null);
      channel.close();
      state.close();
      crons.close();
    });
  });

  const said = () => channel.store.page(KEY, Number.MAX_SAFE_INTEGER, 50).filter((m) => m.fromMe);
  const type = (text: string) =>
    expect(
      channel.submit({
        sessionKey: KEY,
        task: null,
        clientId: crypto.randomUUID(),
        text,
        files: [],
      }).ok,
    ).toBe(true);
  /** Type it, wait for the answer, and return what the model was sent. */
  async function ask(...texts: string[]): Promise<string> {
    const before = said().length;
    for (const text of texts) type(text);
    await until(() => said().length > before && !locks.isBusy(KEY));
    return said().at(-1)!.body;
  }
  const held = (text: string) =>
    [{ text, fromHandle: HANDLE, isGroup: false, attachments: [] }] as unknown as InboundMessage[];
  const snapshot = () => {
    const folder = join(dir, "state", "subject-snapshots");
    return join(folder, readdirSync(folder)[0]!);
  };

  test("is answered by the process started while its text was held", async () => {
    expect(await ask("When is high tide?")).toContain("When is high tide?");
    expect(getWorkerPoolStats()).toMatchObject({ hits: 1, misses: 0, poolSize: 1 });
    expect(started()).toHaveLength(1);

    // The next one finds it warm, and nothing more is started or worked out for it.
    const asked = spyOn(runner, "prepareModel");
    cleanup.push(() => asked.mockRestore());
    await ask("And tomorrow?");
    expect(asked).not.toHaveBeenCalled();
    expect(getWorkerPoolStats()).toMatchObject({ hits: 2, misses: 0 });
    expect(started()).toHaveLength(1);
  });

  test("still shows the turn what was added to its notes, which is shown once", async () => {
    await ask("Hello");
    await evictWarmWorker(KEY, "test");
    notes += "- Moved to Lancaster in May.\n";
    const sent = await ask("Anything new?");
    expect(sent).toContain("Moved to Lancaster in May.");
    expect(getWorkerPoolStats()).toMatchObject({ hits: 2, misses: 0 });
    expect(await ask("And now?")).not.toContain("Moved to Lancaster in May.");
  });

  test("has the prompt the turn would write again after an hour away", async () => {
    await ask("Hello");
    await evictWarmWorker(KEY, "test");
    notes += "- Moved to Lancaster in May.\n";
    const file = snapshot();
    const kept = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...kept, lastTurnMs: Date.now() - 60 * 60_000 }));
    await ask("Anything new?");
    // It is in the prompt now, and the process that was waiting has that prompt.
    expect(JSON.parse(readFileSync(file, "utf8")).text).toContain("Moved to Lancaster in May.");
    expect(getWorkerPoolStats()).toMatchObject({ hits: 2, misses: 0 });
    expect(started()).toHaveLength(2);
  });

  test("gets the browser when a second text of the same turn has a link", async () => {
    await ask("Look at this", "https://example.com/tides");
    expect(getWorkerPoolStats()).toMatchObject({ hits: 1, misses: 0, poolSize: 1 });
    expect(getWorkerPoolStats()!.workers[0]!.rebindKey).toContain("browser=1");
  });

  test("is left alone while its turn runs, before it has ever spoken, and for a guest", async () => {
    const guest = { tier: "vouched", campaignKey: null, campaignContextPath: null } as const;
    const asked = spyOn(access, "deriveGuestLoadout");
    cleanup.push(() => asked.mockRestore());
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const turn = locks.withLock(KEY, () => promise);
    await until(() => locks.isBusy(KEY));
    await prepareHeldTurn(KEY, held("hi"), deps);
    release();
    await turn;
    const stranger = "imessage:dm:+15550100079" as SessionKey;
    await prepareHeldTurn(stranger, held("hi"), deps);
    for (const loadout of [{ ...guest, loadout: "guest" } as const, "blocked" as const]) {
      asked.mockReturnValueOnce(loadout);
      await prepareHeldTurn(KEY, held("hi"), deps);
    }
    expect(getWorkerPoolStats()?.poolSize ?? 0).toBe(0);

    await prepareHeldTurn(KEY, held("hi"), deps);
    expect(getWorkerPoolStats()?.poolSize).toBe(1);
  });

  test("is what the daemon's own pipeline asks for", () => {
    const main = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
    const held = main.slice(main.indexOf("onHeld: (key, held) => {"));
    expect(held.slice(0, held.indexOf("\n    },"))).toContain("prepareHeldTurn(key, held, core)");
  });

  test("keeps its message when the start fails", async () => {
    const broken = { ...deps, contacts: null } as unknown as typeof deps;
    await prepareHeldTurn(KEY, held("hi"), broken);
    expect(getWorkerPoolStats()?.poolSize ?? 0).toBe(0);
  });
});

describe("a start while a turn is getting its worker", () => {
  test("leaves one process, the turn's", async () => {
    const dir = scratch();
    const started = fakeCli(dir);
    const pool = new WorkerPool({ maxWorkers: 2, idleEvictMs: 3_600_000, perTurnIdleMs: 60_000 });
    cleanup.push(() => pool.stop());
    const spawn = {
      argv: ["--replay-user-messages", "--resume", "one"],
      env: { ...(process.env as Record<string, string>), PATH: `${dir}:${process.env.PATH}` },
      cwd: dir,
      perTurnIdleMs: 60_000,
      sessionKey: KEY,
    };
    const content = [{ type: "text", text: "hi" }];
    const stdinPayload = `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
    const turn = (rebindKey: string) =>
      pool.run({ sessionKey: KEY, rebindKey, spawn, payload: { stdinPayload } });
    expect((await turn("before")).ok).toBe(true);

    // The old process is on its way out and the new one is not there yet.
    const next = turn("after");
    pool.prepare({ sessionKey: KEY, rebindKey: "after", spawn });
    expect((await next).ok).toBe(true);
    expect(started()).toHaveLength(2);
    expect(pool.size()).toBe(1);

    // And it can be started ahead again once it has gone.
    await pool.evict(KEY, "test");
    pool.prepare({ sessionKey: KEY, rebindKey: "after", spawn });
    await until(() => started().length === 3);
  });
});
