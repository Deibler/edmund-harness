/**
 * The recall index lives in a process of its own. Until 2026-12-24 the daemon
 * held it, and searching it, collecting its garbage or reading it back from
 * swap held the one thread every conversation shares.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { semanticRecallTools } from "../src/mcp/tools/semantic-recall.ts";
import { withRecallLines } from "../src/memory/auto-recall.ts";
import type { AutoRecallResult } from "../src/memory/auto-recall.ts";
import type { OutageEvent } from "../src/memory/outage.ts";
import type { RecallOptions } from "../src/memory/recall-asks.ts";
import { RecallClient, type RecallClientOptions } from "../src/memory/recall-client.ts";
import {
  askRecallProcess,
  recallSocketPath,
  serveToolSearches,
} from "../src/memory/recall-socket.ts";
import type { SearchHit } from "../src/memory/vector-store.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { goneAtOnce } from "./_gone-at-once.ts";

const REPO = join(import.meta.dir, "..");
const fake = new URL("./fixtures/fake-recall-process.ts", import.meta.url);
const opts: RecallOptions = { chatGuid: "any;-;+15550100001", limit: 5, minScore: 0 } as never;
type FakeAnswer = { pid: number; refs: unknown; profile: unknown };

let client: RecallClient | null = null;
const outages: OutageEvent[] = [];
function start(more: Partial<RecallClientOptions> = {}): RecallClient {
  client = new RecallClient({
    script: fake,
    onOutage: (e) => outages.push(e),
    restartMs: 10,
    ...more,
  });
  client.start();
  return client;
}
const ask = async (text: string, more: Partial<RecallOptions> = {}) =>
  (await client!.recall(text, { ...opts, ...more })) as unknown as FakeAnswer;
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
async function until(ok: () => boolean, ms = 4_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (ok()) return true;
  return ok();
}

afterEach(() => {
  client?.close();
  client = null;
  outages.length = 0;
});

describe("asking the recall process", () => {
  test("a search that holds its thread leaves this one free", async () => {
    start();
    await ask("ready");
    let longest = 0;
    let last = performance.now();
    const beat = () => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    };
    const beating = setInterval(beat, 5);
    await ask("hold the thread");
    // Once more: a hold just before the answer came has had no beat after it.
    beat();
    clearInterval(beating);
    expect(longest).toBeLessThan(400);
  });

  test("what was already shown arrives as the sets and maps recall reads", async () => {
    start();
    const got = await ask("x", {
      excludeRefs: new Set(["msg:1"]),
      profile: new Map([["person:a#0", { source: "s", hidden: "h" }]]),
    });
    expect(got).toMatchObject({ refs: ["msg:1"], profile: ["person:a#0"] });
  });

  test("what it cannot answer is an error, not silence", async () => {
    start();
    await expect(ask("fail")).rejects.toThrow("no");
  });

  test("a reply is not held for an answer that does not come", async () => {
    start({ recallMs: 60 });
    await expect(ask("say nothing")).rejects.toThrow(/no answer in 0.06 s/);
  });
});

describe("when the recall process dies", () => {
  test("whoever waits is told, and the next to ask is answered by a new one", async () => {
    start();
    const { pid } = await ask("x");
    await expect(ask("die")).rejects.toThrow(/exited \(code 9\)/);
    const next = await ask("x");
    expect(next.pid).not.toBe(pid);
  });

  test("one that stopped answering is replaced", async () => {
    // Up first: on a busy machine a start alone can take the 60 ms.
    const up = start({ recallMs: 60 }) as unknown as { ready: boolean };
    expect(await until(() => up.ready)).toBe(true);
    const { pid } = await ask("x");
    for (let i = 0; i < 3; i++) await expect(ask("say nothing")).rejects.toThrow();
    expect(await until(() => gone(pid))).toBe(true);
  });

  test("the operator hears of an outage once, and of its end", async () => {
    start({ recallMs: 60, outageAfter: { failures: 2, ms: 0 } });
    for (let i = 0; i < 3; i++) await expect(ask("say nothing")).rejects.toThrow();
    expect(outages.map((e) => [e.kind, e.part])).toEqual([["failing", "recall process"]]);
    for (let tries = 0; tries < 50 && outages.length < 2; tries++) {
      await ask("x").catch(() => Bun.sleep(20));
    }
    expect(outages.map((e) => e.kind)).toEqual(["failing", "recovered"]);
  });

  test("one that cannot start is tried again, at longer and longer waits", async () => {
    const starts: number[] = [];
    const spawn = Bun.spawn;
    Bun.spawn = ((...args: Parameters<typeof spawn>) => {
      starts.push(performance.now());
      return spawn(...args);
    }) as typeof spawn;
    try {
      start({ script: new URL("./fixtures/no-such-process.ts", import.meta.url), restartMs: 40 });
      expect(await until(() => starts.length >= 4)).toBe(true);
    } finally {
      Bun.spawn = spawn;
    }
    expect(starts[3]! - starts[2]!).toBeGreaterThan(155);
  });

  test("one that is gone before it was handed over is started again", async () => {
    const spawn = Bun.spawn;
    try {
      Bun.spawn = goneAtOnce(spawn);
      start();
      Bun.spawn = spawn;
      await expect(ask("x")).rejects.toThrow(/exited/);
      expect((await ask("x")).pid).toBeGreaterThan(0);
    } finally {
      Bun.spawn = spawn;
    }
  });

  test("it does not outlive a daemon that closes it, or one that is killed", async () => {
    start();
    const { pid } = await ask("x");
    client!.close();
    expect(await until(() => gone(pid))).toBe(true);
    await expect(ask("x")).rejects.toThrow("closed");
    // The real process ends with the pipe, however the daemon ended.
    const real = readFileSync(join(REPO, "src/boot/recall-process.ts"), "utf8");
    expect(real).toContain('process.on("disconnect", () => process.exit(0));');
  });
});

describe("a conversation's own search", () => {
  const hit: SearchHit = {
    ref: "msg:shed",
    kind: "message",
    chatGuid: "any;-;+15550100001",
    sender: "me",
    ts: Date.UTC(2026, 5, 1),
    text: "The shed roof goes on Saturday.",
    score: 0.8,
    rankScore: 0.8,
  };
  // Short: a socket's path has a limit of about a hundred characters.
  const dataDir = () => mkdtempSync(join(tmpdir(), "rs-"));
  const search = (dir: string) => {
    const [tool] = semanticRecallTools({
      dataDir: dir,
      chatGuids: ["any;-;+15550100001"],
      sessionKey: "imessage:dm:+15550100001",
      sessionTier: "operator",
      chatDb: { query: () => ({ all: () => [], get: () => null }) },
      contacts: new ContactBook([]),
      config: {
        memory_recall: {
          enabled: true,
          provider: "none",
          model: "m",
          dim: 4,
          index_db: "r.sqlite",
        },
        keys: { openai: "" },
      },
    } as never);
    return tool!.handler({ query: "shed roof", limit: 3 } as never) as Promise<{
      isError?: boolean;
      content: { text: string }[];
    }>;
  };

  test("is answered by the process that has the index, and loads none itself", async () => {
    const dir = dataDir();
    const asked: unknown[] = [];
    const server = serveToolSearches(recallSocketPath(dir), async (what) => {
      asked.push(what);
      return { hits: [hit], rows: 7 };
    });
    try {
      const said = await search(dir);
      expect(said.content[0]!.text).toContain("The shed roof goes on Saturday.");
      expect(asked).toMatchObject([
        { text: "shed roof", limit: 3, scope: { kind: "this-chat", chatGuid: hit.chatGuid } },
      ]);
      expect(existsSync(join(dir, "db", "r.sqlite"))).toBe(false);
      // Another account on this Mac must not be able to ask.
      expect(statSync(recallSocketPath(dir)).mode & 0o777).toBe(0o600);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an error there is said, and is no reason to load a second copy", async () => {
    const dir = dataDir();
    const server = serveToolSearches(recallSocketPath(dir), async () => {
      throw new Error("the index is on fire");
    });
    try {
      const said = await search(dir);
      expect(said).toMatchObject({ isError: true, content: [{ text: "the index is on fire" }] });
      expect(existsSync(join(dir, "db", "r.sqlite"))).toBe(false);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("one that does not answer is an error too", async () => {
    const dir = dataDir();
    const server = serveToolSearches(recallSocketPath(dir), () => new Promise(() => {}));
    try {
      const ask = { text: "x", scope: { kind: "global" as const } };
      expect(await askRecallProcess(dir, ask, 50)).toEqual({ error: "no answer in 0.05 s" });
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no process there, or only the socket of a dead one, it searches for itself", async () => {
    const dir = dataDir();
    try {
      expect(await askRecallProcess(dir, { text: "x", scope: { kind: "global" } })).toBeNull();
      expect((await search(dir)).content[0]!.text).toContain("no matches");
      expect(existsSync(join(dir, "db", "r.sqlite"))).toBe(true);
      const path = recallSocketPath(dir);
      const dead = Bun.spawn(
        [
          process.execPath,
          "-e",
          `require("fs").mkdirSync(require("path").dirname(${JSON.stringify(path)}),{recursive:true});
           Bun.serve({unix:${JSON.stringify(path)},fetch:()=>new Response("")});
           process.kill(process.pid,"SIGKILL")`,
        ],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
      await dead.exited;
      expect(existsSync(path)).toBe(true);
      expect(await askRecallProcess(dir, { text: "x", scope: { kind: "global" } })).toBeNull();
      // And the next process binds over what it left.
      const next = serveToolSearches(path, async () => ({ hits: [], rows: 1 }));
      const answer = await askRecallProcess(dir, { text: "x", scope: { kind: "global" } });
      await next.stop();
      expect(answer).toEqual({ hits: [], rows: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("who holds the index", () => {
  test("the names in a recalled line are put there by the daemon", () => {
    const bare = {
      recent: [{ ref: "msg:1", ts: Date.now(), sender: "+15550100002", text: "hi", score: 0.9 }],
      deep: [],
      senderInChat: [],
      timeScoped: [],
    } as unknown as AutoRecallResult;
    expect(withRecallLines(bare, () => "Dana").recentLines[0]).toContain("Dana (0.90): hi");
  });

  test("one process loads it to search, and it is not the daemon", async () => {
    const opens: string[] = [];
    for await (const file of new Glob("src/**/*.ts").scan({ cwd: REPO })) {
      if (/new VectorStore\(/.test(readFileSync(join(REPO, file), "utf8"))) opens.push(file);
    }
    expect(opens.sort()).toEqual(
      [
        "src/boot/recall-index.ts",
        // These write a row or two and never load the cache.
        "src/memory/index-artifact.ts",
        "src/memory/shadow-check-child.ts",
        "src/memory/summary-writer.ts",
        // Only when no recall process is running.
        "src/mcp/tools/semantic-recall.ts",
      ].sort(),
    );
    // The daemon is main.ts and everything it is wired from, but for the process itself.
    const daemon = ["src/main.ts", ...new Glob("src/boot/*.ts").scanSync(REPO)].filter(
      (file) => !/recall-(index|process)\.ts$/.test(file),
    );
    expect(daemon.length).toBeGreaterThan(20);
    for (const file of daemon)
      expect([file, readFileSync(join(REPO, file), "utf8").includes("recall-index")]).toEqual([
        file,
        false,
      ]);
  });
});
