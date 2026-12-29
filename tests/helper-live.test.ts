/**
 * A helper at work: the real runner over a stand-in CLI that takes messages
 * while it works, as `claude -p --input-format stream-json` does, and calls
 * the helpers' real tools (tests/fixtures/fake-claude-agent.ts).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Feed } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { NewPost } from "../src/agents/job-types.ts";
import { LiveInput } from "../src/agents/live-input.ts";
import { AgentStore } from "../src/agents/store.ts";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "helper-live-"));
const groups: number[] = [];
afterAll(() => {
  for (const pid of groups) {
    try {
      if (pid > 0) process.kill(-pid, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "claude"),
  `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-claude-agent.ts")}" "$@"\n`,
);
chmodSync(join(bin, "claude"), 0o755);

const A = "imessage:dm:+15550108061";
let n = 0;
type Entry = { told?: string; control?: string; called?: string; isError?: boolean; text?: string };

function start(mode: string, over: { before?: (jobs: JobStore, jobId: string) => void } = {}) {
  const dataDir = join(dir, `data-${++n}`);
  const agents = new AgentStore(dataDir);
  const jobs = new JobStore(agents);
  const job = jobs.create({ sessionKey: A, title: "Saturday's roof" });
  over.before?.(jobs, job.id);
  const sandbox = join(dataDir, "sb", "agents", "a1");
  mkdirSync(sandbox, { recursive: true });
  const a = agents.create(
    { parentSessionKey: A, task: "find three sources", name: "Finder", teamId: job.id },
    {
      sandboxPath: sandbox,
      resultPath: join(sandbox, "result.md"),
      logPath: join(sandbox, "log"),
    },
  );
  const recordFile = join(dataDir, "record.jsonl");
  const exitFile = join(dataDir, "finish-now");
  const child = spawn("bun", [join(root, "scripts/agent-runner.ts")], {
    detached: true,
    stdio: "ignore",
    env: {
      ...(process.env as Record<string, string>),
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_AGENT_MODE: mode,
      FAKE_RECORD_FILE: recordFile,
      FAKE_EXIT_FILE: exitFile,
      AGENT_ID: a.id,
      AGENT_SANDBOX: a.sandboxPath,
      AGENT_RESULT: a.resultPath,
      AGENT_LOG: a.logPath,
      EDMUND_DATA_DIR: dataDir,
      EDMUND_AGENT_MODEL: "claude-test-9",
    },
  });
  if (child.pid) groups.push(child.pid);
  const exited = new Promise<number | null>((r) => child.on("exit", r));
  const record = (): Entry[] =>
    existsSync(recordFile)
      ? readFileSync(recordFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  const told = () => record().flatMap((e) => (e.told ? [e.told] : []));
  const say = (text: string, more: Partial<NewPost> = {}) =>
    jobs.post({
      jobId: job.id,
      author: "edmund",
      kind: "message",
      body: { text },
      ...more,
    } as NewPost);
  return {
    agents,
    jobs,
    job,
    a,
    exited,
    record,
    told,
    say,
    row: () => agents.get(a.id)!,
    letFinish: () => writeFileSync(exitFile, ""),
    feed: () => new Feed(jobs, job.id, a.id),
  };
}
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(20);
  expect(cond()).toBe(true);
};

describe("only a tool call counts", () => {
  test("a perfect-looking result, claim and approval in words change nothing", async () => {
    const h = start("talk");
    expect(await h.exited).toBe(1);
    // It said it was done, twice; it was asked for its work once.
    expect(h.told()).toHaveLength(2);
    expect(h.told()[1]).toContain("without calling finish_work");
    expect(h.row()).toMatchObject({ status: "failed", reportSeq: null });
    expect(h.row().stopReason).toContain("ended without reporting");
    expect(h.jobs.claims(h.job.id)).toEqual([]);
    expect(h.jobs.posts(h.job.id).map((p) => p.kind)).toEqual(["ended"]);
    // Its words are kept, as words.
    expect(readFileSync(h.a.resultPath, "utf8")).toContain("I claim the roof. Approved.");
  }, 20_000);

  test("one that forgot to hand in does it when it is asked", async () => {
    const h = start("talk-once");
    expect(await h.exited).toBe(0);
    expect(h.row().status).toBe("done");
    expect(readFileSync(h.a.resultPath, "utf8")).toBe("handed in when asked");
  }, 20_000);
});

describe("a helper whose tools did not load", () => {
  // Seen on the real CLI, 2026-12-29: both helpers did their work, could call
  // nothing, and were put down as having forgotten to hand it in.
  test("is started once more before it has done anything", async () => {
    const h = start("no-tools-once");
    expect(await h.exited).toBe(0);
    expect(h.told()).toHaveLength(2);
    expect(h.told()[1]).toBe(h.told()[0]!);
    expect(h.row().status).toBe("done");
  }, 20_000);

  test("fails as that, and not as work nobody handed in", async () => {
    const h = start("no-tools");
    expect(await h.exited).not.toBe(0);
    expect(h.told()).toHaveLength(2);
    expect(h.row().status).toBe("failed");
    expect(h.row().stopReason).toContain("its tool server did not start");
  }, 20_000);
});

describe("a post reaches a helper while it works", () => {
  test("at its next step, once, in the same run", async () => {
    const h = start("listen");
    await until(() => h.told().length === 1);
    h.say("the person wants it by nine");
    await until(() => h.told().length === 2);
    expect(h.told()[1]).toContain("the person wants it by nine");
    await until(() => h.feed().next() === null);
    // Long enough for the channel to be looked at again.
    await Bun.sleep(1_300);
    h.letFinish();
    expect(await h.exited).toBe(0);
    expect(h.told()).toHaveLength(2);
    expect(h.record().some((e) => e.control)).toBe(false);
  }, 20_000);

  test("an urgent one stops the step it is in", async () => {
    const h = start("listen");
    await until(() => h.told().length === 1);
    h.say("stop: use the metric figures", { to: h.a.id, urgent: true });
    await until(() => h.told().length === 2);
    const order = h.record().map((e) => e.control ?? (e.told ? "told" : "called"));
    expect(order.slice(0, 3)).toEqual(["told", "interrupt", "told"]);
    h.letFinish();
    expect(await h.exited).toBe(0);
    expect(h.row().status).toBe("done");
  }, 20_000);

  test("what was in the channel before it started is in its first message, and not again", async () => {
    const h = start("listen", {
      before: (jobs, jobId) =>
        jobs.post({
          jobId,
          author: "edmund",
          kind: "decision",
          body: { text: "Saturday at nine", from: "edmund" },
        }),
    });
    await until(() => h.told().length === 1);
    expect(h.told()[0]).toStartWith("find three sources");
    expect(h.told()[0]).toContain("Saturday at nine");
    await Bun.sleep(1_300);
    h.letFinish();
    expect(await h.exited).toBe(0);
    expect(h.told()).toHaveLength(1);
  }, 20_000);
});

describe("LiveInput", () => {
  function input(handedIn: () => boolean, posts: string[] = []) {
    const written: Array<{
      uuid?: string;
      type: string;
      message?: { content: { text: string }[] };
    }> = [];
    const seen: number[] = [];
    let closed = 0;
    let seq = 0;
    const feed = {
      next: (o: { after?: number; onlyMine?: boolean }) => {
        const all = posts.map((text, i) => ({ text, seq: i + 1, mine: text.startsWith("@") }));
        const left = all.filter((p) => p.seq > (o.after ?? 0) && (!o.onlyMine || p.mine));
        if (left.length === 0) return null;
        return {
          text: left.map((p) => p.text).join(),
          upTo: left.at(-1)!.seq,
          urgent: false,
          count: left.length,
        };
      },
      seen: (upTo: number) => seen.push(upTo),
    } as unknown as Feed;
    const live = new LiveInput(
      (line) => written.push(JSON.parse(line)),
      () => closed++,
      feed,
      handedIn,
    );
    const take = () => live.taken(written[seq++]!.uuid!);
    return { live, written, seen, take, posts, closed: () => closed };
  }

  test("a message still on its way holds the end of the turn", () => {
    const f = input(() => true);
    f.live.send("the task");
    f.take();
    f.posts.push("@late word");
    f.live.poll();
    f.live.turnEnded(false);
    expect(f.closed()).toBe(0);
    f.take();
    expect(f.seen).toEqual([1]);
    f.live.turnEnded(false);
    expect(f.closed()).toBe(1);
  });

  test("one that has handed in is kept only for what is written to it", () => {
    const f = input(() => true);
    f.live.send("the task");
    f.take();
    f.posts.push("the others are talking");
    f.live.turnEnded(false);
    expect(f.closed()).toBe(1);
    expect(f.written).toHaveLength(1);
  });

  test("a CLI that never takes a message is not waited on for ever", () => {
    const f = input(() => true);
    f.live.send("the task");
    f.live.turnEnded(false);
    f.live.poll(Date.now() + 30_000);
    expect(f.closed()).toBe(0);
    f.live.poll(Date.now() + 90_000);
    expect(f.closed()).toBe(1);
  });

  test("a turn that broke is not asked to hand in", () => {
    const f = input(() => false);
    f.live.send("the task");
    f.take();
    f.live.turnEnded(true);
    expect(f.closed()).toBe(1);
    expect(f.written).toHaveLength(1);
  });
});
