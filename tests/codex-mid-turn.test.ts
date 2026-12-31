/**
 * A message that arrives while a Codex turn runs (src/codex/mid-turn.ts).
 *
 * Measured on the real CLI (0.179, gpt-6.3-astra, 2026-12-18), three runs of
 * a task of three 4 s commands with a question left 3, 6 and 9 s in: each
 * time the model answered the question as a text while the task carried on,
 * gave the task's answer at the end, and the message was counted as seen.
 * What these hold is the harness's side of that: who is handed a message,
 * when it counts as seen, and what happens to one nobody took.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takePosts } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { AgentStore } from "../src/agents/store.ts";
import { takeSeenMidTurn } from "../src/claude/mid-turn.ts";
import { injectIntoRunningTurn, injectIntoRunningTurnAndConfirm } from "../src/claude/warm-pool.ts";
import { injectIntoCodexTurn, openCodexTurn, takeForCodexTurn } from "../src/codex/mid-turn.ts";
import { HOOK_TIMEOUT_SECONDS, codexWatchHookArgs } from "../src/security/watch/address.ts";
import { hookAnswerer } from "../src/watch/server.ts";

const KEY = "imessage:dm:+15550100021";
const closers: Array<() => void> = [];
function open(sessionKey = KEY) {
  const turn = openCodexTurn(sessionKey);
  closers.push(turn.close);
  return turn;
}
afterEach(() => {
  for (const close of closers.splice(0)) close();
  takeSeenMidTurn(KEY);
});

describe("a message left for a running Codex turn", () => {
  test("waits for the turn's next tool step, and counts as seen once handed over", () => {
    const turn = open();
    const first = injectIntoCodexTurn(KEY, "first");
    const second = injectIntoCodexTurn(KEY, "second");
    expect(first).toMatchObject({ ok: true, queued: true });
    expect(takeSeenMidTurn(KEY).size).toBe(0);

    expect(takeForCodexTurn(KEY, turn.turn)).toBe("first\n\nsecond");
    const seen = takeSeenMidTurn(KEY);
    expect(first?.ok && seen.has(first.uuid)).toBe(true);
    expect(second?.ok && seen.has(second.uuid)).toBe(true);
    // Handed over once.
    expect(takeForCodexTurn(KEY, turn.turn)).toBeNull();
  });

  test("is handed to that turn's process and no other", () => {
    const turn = open();
    injectIntoCodexTurn(KEY, "for the conversation");
    // A job in a session of its own shares the key and has no token; a
    // Claude worker's hook carries none; an older turn's token is not this one.
    expect(takeForCodexTurn(KEY, null)).toBeNull();
    expect(takeForCodexTurn(KEY, "another-turn")).toBeNull();
    expect(takeForCodexTurn("imessage:dm:+15550100022", turn.turn)).toBeNull();
    expect(takeSeenMidTurn(KEY).size).toBe(0);
    expect(takeForCodexTurn(KEY, turn.turn)).toBe("for the conversation");
  });

  test("one the turn never took was not seen, and its sender is told so", () => {
    const turn = open();
    const settled: boolean[] = [];
    injectIntoCodexTurn(KEY, "too late", (joined) => settled.push(joined));
    turn.close();
    expect(settled).toEqual([false]);
    expect(takeSeenMidTurn(KEY).size).toBe(0);
    // With the turn over there is nothing to leave it with.
    expect(injectIntoCodexTurn(KEY, "after")).toBeNull();
    expect(takeForCodexTurn(KEY, turn.turn)).toBeNull();
  });

  test("an old turn's end does not close the turn that followed it", () => {
    const old = open();
    const next = open();
    old.close();
    expect(injectIntoCodexTurn(KEY, "for the new one")).not.toBeNull();
    expect(takeForCodexTurn(KEY, next.turn)).toBe("for the new one");
  });
});

describe("the one injector, whichever CLI runs the turn", () => {
  test("a Codex turn takes it; with none it is the pool's to answer", async () => {
    expect(injectIntoRunningTurn(KEY, "nobody home").ok).toBe(false);
    expect(await injectIntoRunningTurnAndConfirm(KEY, "nobody home")).toBe(false);

    const turn = open();
    expect(injectIntoRunningTurn(KEY, "hello")).toMatchObject({ ok: true, queued: true });
    const joined = injectIntoRunningTurnAndConfirm(KEY, "and this");
    expect(takeForCodexTurn(KEY, turn.turn)).toBe("hello\n\nand this");
    expect(await joined).toBe(true);

    const missed = injectIntoRunningTurnAndConfirm(KEY, "after its last step");
    turn.close();
    expect(await missed).toBe(false);
  });
});

describe("the watch's answer after a tool step carries it", () => {
  const HOOK_KEY = "k-test";
  const post = (query: string, session = KEY) =>
    new Request(`http://127.0.0.1/post/${encodeURIComponent(session)}${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${HOOK_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "echo alpha" },
        tool_use_id: "c1",
        tool_response: "alpha",
      }),
    });
  type Opts = {
    after?: () => Promise<void>;
    note?: string;
    now?: () => number;
    helperPosts?: (session: string) => string | null;
  };
  function endpoint(opts: Opts = {}) {
    return hookAnswerer(
      { before: async () => ({ allow: true }), after: opts.after ?? (async () => {}) },
      async () => ({}),
      () => HOOK_KEY,
      {
        annotate: opts.note ? () => opts.note ?? null : undefined,
        now: opts.now,
        helperPosts: opts.helperPosts,
      },
    );
  }
  const contextOf = async (response: Response) =>
    ((await response.json()) as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext;

  test("to the turn it was left for, beside whatever else the answer carries", async () => {
    const turn = open();
    injectIntoCodexTurn(KEY, "[a new message arrived]");
    // A hook call without the turn's token takes nothing.
    expect(await contextOf(await endpoint().answer(post("?cli=codex")))).toBeUndefined();
    const answered = await contextOf(
      await endpoint({ note: "settled: the blue one" }).answer(
        post(`?cli=codex&turn=${turn.turn}`),
      ),
    );
    expect(answered).toBe("settled: the blue one\n\n[a new message arrived]");
    expect(takeSeenMidTurn(KEY).size).toBe(1);
    // And the step after it carries nothing more.
    expect(
      await contextOf(await endpoint().answer(post(`?cli=codex&turn=${turn.turn}`))),
    ).toBeUndefined();
  });

  test("to a helper on Codex: what is new in its channel, once, and to it alone", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "codex-helper-"));
    const agents = new AgentStore(dataDir);
    const jobs = new JobStore(agents);
    const job = jobs.create({ sessionKey: KEY, title: "Saturday's roof" });
    const dir = join(dataDir, "a1");
    const helper = agents.create(
      { parentSessionKey: KEY, task: "t", name: "Prices", teamId: job.id },
      { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
    );
    agents.claimRunning(helper.id, 0);
    jobs.post({
      jobId: job.id,
      author: "edmund",
      kind: "message",
      body: { text: "metric, please" },
    });
    const hooks = endpoint({ helperPosts: (session) => takePosts(agents, session) });
    const ask = async (query: string, session = `agent:${helper.id}`) =>
      contextOf(await hooks.answer(post(query, session)));
    // A helper on Claude hears it on its input, and would hear it twice.
    expect(await ask("")).toBeUndefined();
    expect(await ask("?cli=codex", KEY)).toBeUndefined();
    expect(await ask("?cli=codex")).toContain("metric, please");
    expect(await ask("?cli=codex")).toBeUndefined();
    // One that has ended is told by carrying it on, not here.
    jobs.post({ jobId: job.id, author: "edmund", kind: "message", body: { text: "and one more" } });
    agents.finishIfActive(helper.id, "done", 0);
    expect(await ask("?cli=codex")).toBeUndefined();
    agents.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a failure inside the watch does not cost the turn its message", async () => {
    const turn = open();
    injectIntoCodexTurn(KEY, "still delivered");
    const hooks = endpoint({
      after: async () => {
        throw new Error("the watch tripped over itself");
      },
    });
    expect(await contextOf(await hooks.answer(post(`?cli=codex&turn=${turn.turn}`)))).toBe(
      "still delivered",
    );
  });

  test("an answer that would come after the hook gave up hands nothing over", async () => {
    const turn = open();
    injectIntoCodexTurn(KEY, "kept for the next step");
    let clock = 0;
    const slow = endpoint({
      now: () => clock,
      after: async () => {
        clock += HOOK_TIMEOUT_SECONDS.after * 1000;
      },
    });
    expect(
      await contextOf(await slow.answer(post(`?cli=codex&turn=${turn.turn}`))),
    ).toBeUndefined();
    expect(takeSeenMidTurn(KEY).size).toBe(0);
    // It is still there for a step that answers in time.
    expect(await contextOf(await endpoint().answer(post(`?cli=codex&turn=${turn.turn}`)))).toBe(
      "kept for the next step",
    );
  });
});

describe("a Codex turn is opened to messages where it is started", () => {
  test("the turn's token rides in the hook's address", () => {
    const address = { port: 4123, key: "k-test" };
    const withTurn = codexWatchHookArgs(address, KEY, { turn: "t-1" }).join(" ");
    expect(withTurn).toContain(`/post/${encodeURIComponent(KEY)}?cli=codex&turn=t-1'`);
    expect(codexWatchHookArgs(address, KEY).join(" ")).not.toContain("turn=");
  });

  test("only a conversation's own turn with a watch to call, and closed however it ends", () => {
    const runner = readFileSync(join(import.meta.dir, "..", "src/codex/runner.ts"), "utf8");
    expect(runner).toContain(
      "const midTurn = watchAddress && !own ? openCodexTurn(input.sessionKey) : null;",
    );
    expect(runner).toContain("turn: midTurn?.turn,");
    expect(runner).toMatch(/\} finally \{\s*\/\/[^\n]*\n\s*midTurn\?\.close\(\);\s*\}/);
    // The opening comes before the first attempt and the close after the last.
    expect(runner.indexOf("openCodexTurn(input.sessionKey)")).toBeLessThan(
      runner.indexOf("result = await attempt(priorId);"),
    );
  });
});
