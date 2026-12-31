/**
 * A thread per CLI for one conversation.
 *
 * Until 2026-12-18 a conversation kept one thread, and a turn on the other
 * CLI dropped it. A call on a Claude model in a conversation whose main
 * model is on Codex started the conversation over twice, and the thread that
 * came after the call knew nothing said on it. Now the outgoing thread is
 * set aside and carried on later, and its first turn back opens with what
 * was said meanwhile, texts and call speech alike.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spokenLines, threadGapReader } from "../src/boot/thread-gap.ts";
import type { CallRecord, Utterance } from "../src/calls/types.ts";
import type { RunInput } from "../src/claude/runner.ts";
import type { Config } from "../src/config/config.ts";
import { personaFingerprint } from "../src/model/persona.ts";
import {
  enterModelThread,
  settleWhatThreadMissed,
  showWhatThreadMissed,
  startsCold,
} from "../src/model/runner.ts";
import {
  THREAD_GAP_HEADING,
  THREAD_GAP_LIMIT_CHARS,
  gapFits,
  planThread,
  readModelThreads,
  setThreadGapReader,
  threadGapBlock,
  writeModelThreads,
} from "../src/model/thread-park.ts";
import { StateStore } from "../src/sessions/store.ts";
import { asideShown } from "../src/util/aside.ts";

const HOUR = 3_600_000;
const T0 = 1_797_000_000_000;
const carry = { maxParkedMs: 72 * HOUR, canCarry: () => true };
const row = (
  sessionId: string | null,
  backend: "claude" | "codex" | null,
  modelThreads: string | null = null,
  promptHash: string | null = "hash-now",
) => ({ sessionId, backend, promptHash, modelThreads });

describe("what a change of CLI does with a conversation's threads", () => {
  test("the outgoing thread is set aside, and a CLI with none of its own starts one", () => {
    const plan = planThread(row("codex-main", "codex"), "claude", T0, carry);
    expect(plan).toMatchObject({ switched: true, sessionId: null, restored: false });
    expect(plan.write?.backend).toBe("claude");
    expect(readModelThreads(plan.write?.modelThreads).parked.codex).toEqual({
      id: "codex-main",
      atMs: T0,
      promptHash: "hash-now",
    });
  });

  test("on the way back its own thread is carried on, owed everything since it was set aside", () => {
    const away = planThread(row("codex-main", "codex", null, "hash-codex"), "claude", T0, carry);
    // The call ran on a Claude thread; now a text turn on Codex again.
    const back = planThread(
      row("claude-call", "claude", away.write!.modelThreads, "hash-claude"),
      "codex",
      T0 + 10 * 60_000,
      carry,
    );
    expect(back).toMatchObject({ switched: true, sessionId: "codex-main", restored: true });
    // The fingerprint the thread was started under comes back with it.
    expect(back.write?.promptHash).toBe("hash-codex");
    const threads = readModelThreads(back.write?.modelThreads);
    expect(threads.behindSinceMs).toBe(T0);
    expect(threads.parked.claude?.id).toBe("claude-call");
    expect(threads.parked.codex).toBeUndefined();
  });

  test("it is not carried on when what it missed cannot all be shown, or it sat too long", () => {
    const parked = writeModelThreads({
      parked: { codex: { id: "codex-main", atMs: T0, promptHash: null } },
      behindSinceMs: null,
    });
    const cannot = planThread(row("claude-call", "claude", parked), "codex", T0 + HOUR, {
      maxParkedMs: 72 * HOUR,
      canCarry: () => false,
    });
    expect(cannot).toMatchObject({ sessionId: null, restored: false });
    // A thread that was passed over is gone, not left to be found later
    // further behind still.
    expect(readModelThreads(cannot.write?.modelThreads).parked.codex).toBeUndefined();
    const old = planThread(row("claude-call", "claude", parked), "codex", T0 + 73 * HOUR, carry);
    expect(old).toMatchObject({ sessionId: null, restored: false });
    // No idle limit set: age alone does not stop it.
    expect(
      planThread(row("claude-call", "claude", parked), "codex", T0 + 73 * HOUR, {
        maxParkedMs: 0,
        canCarry: () => true,
      }).restored,
    ).toBe(true);
  });

  test("the reader is asked about the stretch since the thread was set aside", () => {
    const asked: number[] = [];
    const parked = writeModelThreads({
      parked: { codex: { id: "codex-main", atMs: T0, promptHash: null } },
      behindSinceMs: null,
    });
    planThread(row("claude-call", "claude", parked), "codex", T0 + HOUR, {
      maxParkedMs: 0,
      canCarry: (sinceMs) => {
        asked.push(sinceMs);
        return true;
      },
    });
    expect(asked).toEqual([T0]);
  });

  test("a thread set aside again before it was caught up is still as far behind as it was", () => {
    const behind = writeModelThreads({ parked: {}, behindSinceMs: T0 });
    const plan = planThread(row("codex-main", "codex", behind), "claude", T0 + 5 * HOUR, carry);
    expect(readModelThreads(plan.write?.modelThreads).parked.codex?.atMs).toBe(T0);
  });

  test("a row with nothing to keep stays empty, and a damaged one reads as empty", () => {
    expect(writeModelThreads({ parked: {}, behindSinceMs: null })).toBeNull();
    expect(readModelThreads("{not json")).toEqual({ parked: {}, behindSinceMs: null });
    expect(readModelThreads(JSON.stringify({ parked: { codex: { id: 7 } } })).parked).toEqual({});
  });
});

describe("what a carried-on thread is shown", () => {
  test("everything said meanwhile, under a heading, oldest first", () => {
    const block = threadGapBlock(
      { lines: ["  [Sam · 3:01 PM] one", "  [You · 3:02 PM] two"], whole: true },
      T0,
    );
    const lines = block.split("\n");
    expect(lines[0]).toBe(THREAD_GAP_HEADING);
    expect(lines.slice(2, 4)).toEqual(["  [Sam · 3:01 PM] one", "  [You · 3:02 PM] two"]);
    expect(lines.at(-1)).toBe("[End of what this thread missed]");
    expect(block).not.toContain("left out");
  });

  test("a stretch too long to show whole does not fit, and one cut says so", () => {
    const long = Array.from({ length: 400 }, (_, i) => `  [Sam · 3:01 PM] ${"x".repeat(80)} ${i}`);
    expect(gapFits({ lines: long, whole: true })).toBe(false);
    expect(gapFits({ lines: ["  [Sam] hi"], whole: false })).toBe(false);
    expect(gapFits({ lines: ["  [Sam] hi"], whole: true })).toBe(true);
    expect(gapFits(null)).toBe(false);
    const block = threadGapBlock({ lines: long, whole: true }, T0);
    expect(block.length).toBeLessThan(THREAD_GAP_LIMIT_CHARS + 1000);
    expect(block).toContain("Older messages from this stretch are left out");
    // The newest lines are the ones kept.
    expect(block).toContain(" 399\n");
    expect(block).not.toContain(" 0\n");
  });
});

describe("texts and call speech, in the order they happened", () => {
  const KEY = "sms:dm:+15550100003";
  const call = {
    id: "call-1",
    conversation: { sessionKey: KEY, chatGuid: "", isGroup: false, label: "Sam", handles: [] },
  } as unknown as CallRecord;
  const said: Utterance[] = [
    { speaker: "caller", text: "can you hear me", atMs: T0 + 2000, heard: true },
    { speaker: "edmund", text: "yes, go ahead", atMs: T0 + 3000, heard: true },
    { speaker: "edmund", text: "the code word is", atMs: T0 + 4000, heard: false },
    { speaker: "caller", text: "after the stretch", atMs: T0 + 90_000, heard: true },
  ];
  const calls = {
    callsSince: (key: string, sinceMs: number) =>
      key === KEY && sinceMs <= T0 + 5000 ? [call] : [],
    liveCall: () => null,
    utterances: () => said,
  };

  test("a call's lines name who spoke, and say when a line was cut off unheard", () => {
    const lines = spokenLines(calls, KEY, T0, T0 + 60_000).map((l) => l.line);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^ {2}\[Sam · .* · on a call\] can you hear me$/);
    expect(lines[1]).toMatch(/^ {2}\[You · .* · on a call\] yes, go ahead$/);
    expect(lines[2]).toEndWith("the code word is (cut off, not heard)");
  });

  test("a call still going is read too", () => {
    const live = { ...calls, callsSince: () => [], liveCall: () => call };
    expect(spokenLines(live, KEY, T0, T0 + 60_000)).toHaveLength(3);
  });

  test("the reader merges texts with speech, and says when the chat held more than it shows", () => {
    const text = (timestampMs: number, body: string, fromMe = false) => ({
      rowId: timestampMs,
      timestampMs,
      fromHandle: "+15550100003",
      fromMe,
      text: body,
      isTapback: false,
      tapbackTargetIsMe: false,
      tapbackTargetHandle: "",
    });
    const texts = [text(T0 + 1000, "calling you now"), text(T0 + 5000, "thanks for that", false)];
    const deps = (history_messages: number) =>
      ({
        config: { behavior: { history_messages } },
        chatDb: null,
        contacts: { label: () => "Sam" },
        sms: { history: () => texts },
      }) as never;
    const gap = threadGapReader(deps(40), () => calls)(KEY, "", T0, T0 + 60_000);
    expect(gap.whole).toBe(true);
    expect(gap.lines.map((l) => l.replace(/ · [^\]]*\]/, "]"))).toEqual([
      "  [Sam] calling you now",
      "  [Sam] can you hear me",
      "  [You] yes, go ahead",
      "  [You] the code word is (cut off, not heard)",
      "  [Sam] thanks for that",
    ]);
    // Two texts returned by a read that returns at most two: there may be more.
    expect(threadGapReader(deps(2), () => calls)(KEY, "", T0, T0 + 60_000).whole).toBe(false);
    // No call record at all is not an error.
    expect(threadGapReader(deps(40), () => null)(KEY, "", T0, T0 + 60_000).lines).toHaveLength(2);
  });
});

describe("a conversation's row through a call on the other CLI", () => {
  const KEY = "imessage:dm:+15550100004";
  const dataDir = mkdtempSync(join(tmpdir(), "thread-park-"));
  const state = new StateStore(dataDir);
  const config = (model: string) =>
    ({
      claude: { model, effort: "high" },
      codex: {},
      facetime: {},
      behavior: { session_idle_hours: 72 },
      paths: { data_dir: dataDir },
      security: {},
    }) as unknown as Config;
  const input = (envelope: string): RunInput =>
    ({ sessionKey: KEY, envelope, senderLabel: "Sam", senderHandle: null }) as unknown as RunInput;
  const gapAsks: Array<{ sinceMs: number; untilMs?: number }> = [];

  beforeEach(() => {
    state.upsertSession({
      sessionKey: KEY,
      claudeSessionId: null,
      chatGuid: "any;-;+15550100004",
      isGroup: 0,
      lastInboundMs: Date.now(),
      lastOutboundMs: Date.now(),
    });
    state.switchModelThread(KEY, {
      sessionId: "codex-main",
      backend: "codex",
      promptHash: personaFingerprint(),
      modelThreads: null,
    });
    gapAsks.length = 0;
    setThreadGapReader((_key, _guid, sinceMs, untilMs) => {
      gapAsks.push({ sinceMs, untilMs });
      return { lines: ["  [Sam · 3:01 PM · on a call] the gate code is 4471"], whole: true };
    });
  });
  afterEach(() => setThreadGapReader(null));
  afterAll(() => {
    state.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a persona change requires history for active and parked Codex threads only", async () => {
    const codex = config("gpt-test-9");
    expect(startsCold(KEY, codex, state)).toBe(false);
    state.setSystemPromptHash(KEY, "previous-persona");
    expect(startsCold(KEY, codex, state)).toBe(true);
    expect((await enterModelThread(KEY, codex, state)).cold).toBe(true);
    await enterModelThread(KEY, config("claude-test-1"), state);
    state.setModelSession(KEY, "claude-call", "claude");
    state.setSystemPromptHash(KEY, "previous-persona");
    expect(startsCold(KEY, config("claude-test-1"), state)).toBe(false);
    expect(startsCold(KEY, codex, state)).toBe(true);
  });

  test("the main thread is set aside for the call and carried on after it, shown the call", async () => {
    // The call's first turn: a Claude model, nothing of its own to carry on.
    const toCall = await enterModelThread(KEY, config("claude-test-1"), state);
    expect(toCall.transition).toMatchObject({ switched: true, sessionId: null, restored: false });
    expect(state.getSession(KEY)).toMatchObject({
      claudeSessionId: null,
      sessionBackend: "claude",
    });
    state.setModelSession(KEY, "claude-call", "claude");
    // Asking again changes nothing: the pipeline asks first, runModel second.
    expect((await enterModelThread(KEY, config("claude-test-1"), state)).transition.switched).toBe(
      false,
    );

    // The text after the call: Codex again.
    expect(startsCold(KEY, config("gpt-test-9"), state)).toBe(false);
    const back = await enterModelThread(KEY, config("gpt-test-9"), state);
    expect(back.transition).toMatchObject({
      switched: true,
      sessionId: "codex-main",
      restored: true,
    });
    const session = state.getSession(KEY)!;
    expect(session).toMatchObject({
      claudeSessionId: "codex-main",
      sessionBackend: "codex",
      systemPromptHash: personaFingerprint(),
    });
    const behind = readModelThreads(session.modelThreads).behindSinceMs!;
    expect(behind).toBeGreaterThan(0);

    // Its first turn back opens with what it missed, up to this turn's own messages.
    const untilMs = Date.now() + 5;
    const missed = showWhatThreadMissed(
      { ...input("what was the gate code?"), gapUntilMs: untilMs },
      state,
    );
    expect(asideShown(missed.input.envelope)).toStartWith(THREAD_GAP_HEADING);
    expect(missed.input.envelope).toContain("the gate code is 4471");
    expect(missed.input.envelope).toEndWith("what was the gate code?");
    expect(gapAsks.at(-1)).toEqual({ sinceMs: behind, untilMs });

    // A failed turn still owes it; a turn that ran does not, and the next is plain.
    settleWhatThreadMissed(state, KEY, missed, { ok: false });
    expect(readModelThreads(state.getSession(KEY)!.modelThreads).behindSinceMs).toBe(behind);
    settleWhatThreadMissed(state, KEY, missed, { ok: true, claudeSessionId: "codex-main" });
    expect(readModelThreads(state.getSession(KEY)!.modelThreads).behindSinceMs).toBeNull();
    expect(showWhatThreadMissed(input("thanks"), state).input.envelope).toBe("thanks");
    // The call's thread is the one set aside now, for the next call.
    expect(readModelThreads(state.getSession(KEY)!.modelThreads).parked.claude?.id).toBe(
      "claude-call",
    );
  });

  test("with nothing to read what it missed, the turn starts a new thread as a switch always did", async () => {
    await enterModelThread(KEY, config("claude-test-1"), state);
    state.setModelSession(KEY, "claude-call", "claude");
    setThreadGapReader(null);
    expect(startsCold(KEY, config("gpt-test-9"), state)).toBe(true);
    const back = await enterModelThread(KEY, config("gpt-test-9"), state);
    expect(back.transition).toMatchObject({ switched: true, sessionId: null, restored: false });
    expect(state.getSession(KEY)).toMatchObject({ claudeSessionId: null, sessionBackend: "codex" });
  });

  test("a gap that cannot be read this turn stays owed; a new thread settles it", async () => {
    await enterModelThread(KEY, config("claude-test-1"), state);
    state.setModelSession(KEY, "claude-call", "claude");
    await enterModelThread(KEY, config("gpt-test-9"), state);
    setThreadGapReader(() => {
      throw new Error("chat.db is locked");
    });
    const unread = showWhatThreadMissed(input("hello"), state);
    expect(unread).toMatchObject({ shown: false, resumesThread: "codex-main" });
    expect(unread.input.envelope).toBe("hello");
    settleWhatThreadMissed(state, KEY, unread, { ok: true, claudeSessionId: "codex-main" });
    expect(readModelThreads(state.getSession(KEY)!.modelThreads).behindSinceMs).not.toBeNull();
    // The runner started a new thread after all (an edited persona, a full one).
    settleWhatThreadMissed(state, KEY, unread, { ok: true, claudeSessionId: "codex-new" });
    expect(readModelThreads(state.getSession(KEY)!.modelThreads).behindSinceMs).toBeNull();
  });

  test("a run in a session of its own touches none of it", () => {
    const own = showWhatThreadMissed({ ...input("job"), ownSession: true } as RunInput, state);
    expect(own).toMatchObject({ behindSinceMs: null, shown: false });
  });
});

describe("the inbound pipeline", () => {
  const turn = readFileSync(join(import.meta.dir, "..", "src/channels/turn.ts"), "utf8");

  test("changes thread before anything of its own writes the row", () => {
    // It used to clear the thread itself on a change of CLI, and its first
    // write then left nothing to set aside.
    const enter = turn.indexOf("await enterModelThread(key, config, state)");
    expect(enter).toBeGreaterThan(0);
    // Everything that writes the row, here or in a part of the turn, comes after.
    for (const writes of ["await flushQueuedReply(", "openDelivery(", "state.markTurnStart("])
      expect([writes, turn.indexOf(writes) > enter]).toEqual([writes, true]);
    expect(turn).not.toContain("state.upsertSession(");
    // What runs before it is the admission, which writes nothing of the kind.
    const parts = join(import.meta.dir, "..", "src/channels/turn");
    expect(readFileSync(join(parts, "admission.ts"), "utf8")).not.toMatch(
      /upsertSession\(|markTurnStart\(|setClaudeSessionId\(/,
    );
    for (const file of readdirSync(parts))
      expect(readFileSync(join(parts, file), "utf8")).not.toContain("transitionModelSession");
    expect(turn).not.toContain("transitionModelSession");
  });

  test("says where its own messages begin, so they are not shown twice", () => {
    expect(turn).toContain("gapUntilMs: first.timestampMs,");
  });

  test("the daemon sets the reader at start", () => {
    const main = readFileSync(join(import.meta.dir, "..", "src/main.ts"), "utf8");
    expect(main).toContain("wireThreadGap(deps, config.paths.data_dir);");
  });
});
