import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMirrorRuntime } from "../integrations/mirror/index.ts";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { isClosing } from "../integrations/mirror/src/followup.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import { ReplyStream } from "../integrations/mirror/src/reply-stream.ts";
import { SpeechSidecar } from "../integrations/mirror/src/speech.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import { SessionPipeline } from "../src/channels/pipeline.ts";
import { WorkerPool } from "../src/claude/pool.ts";
import type { Config } from "../src/config/config.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { SessionLocks } from "../src/sessions/locks.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) await Bun.sleep(10);
}
const tick = () => Bun.sleep(5);

/** The real package start-up against a pretend screen: the wiring is under test. */
async function runtime(heard: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "edmund-mirror-speed-"));
  const frames: Array<Record<string, unknown>> = [];
  let screen: { send(data: string): void } | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const headers = { "Sec-WebSocket-Protocol": "constellation-mirror-v2" };
      if (bunServer.upgrade(request, { headers })) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(socket) {
        screen = socket;
        socket.send(JSON.stringify({ v: 2, type: "hello", node: "pi", revision: 0, protocol: 2 }));
      },
      message(socket, raw) {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>;
        frames.push(frame);
        socket.send(JSON.stringify({ v: 2, type: "ack", replyTo: frame.id, status: "accepted" }));
      },
    },
  });
  const spies = [
    spyOn(SpeechSidecar.prototype, "installed").mockReturnValue(true),
    spyOn(SpeechSidecar.prototype, "warmup").mockImplementation(async () => {}),
    spyOn(SpeechSidecar.prototype, "synthesize").mockImplementation(async () => null),
    spyOn(SpeechSidecar.prototype, "transcribe").mockImplementation(
      async () => heard.shift() ?? "",
    ),
  ];
  const enqueued: InboundMessage[] = [];
  const prepared: string[] = [];
  const running = await startMirrorRuntime({
    config: {
      mirror: {
        enabled: true,
        host: "127.0.0.1",
        port: server.port,
        token: "speed-test-household-token",
        kokoro_enabled: true,
      },
      paths: { data_dir: dir },
      alerts: { operator_handle: "+15550100001" },
      owner: { name: "Test Owner" },
      contacts: [],
      keys: {},
    } as unknown as Config,
    channel: {
      pipeline: {
        enqueue: (_key: string, message: InboundMessage) => enqueued.push(message),
        cancelQueued: () => 0,
      },
      interruptTurn: () => true,
      setLifecycle: () => {},
      setDeliverer: () => {},
      prepareTurn: (key: string, from: string) => prepared.push(`${key} ${from}`),
    },
  } as never);
  cleanup.push(async () => {
    await running?.stop();
    server.stop(true);
    for (const spy of spies) spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
  await until(() => frames.some((frame) => frame.type === "snapshot"));
  let sent = 0;
  const send = (frame: Record<string, unknown>) =>
    screen!.send(JSON.stringify({ v: 2, id: `${frame.type}:${++sent}`, ...frame }));
  return { send, enqueued, prepared, frames };
}

const wav = Buffer.alloc(100).toString("base64");

describe("from the wake message to a started turn", () => {
  // The name often comes back as "And". With a question or command next, the
  // first try is enough however low the score; without one it takes a second.
  for (const [score, words, tries] of [
    [0.403, "And tell me about the tides.", 1],
    [0.617, "And keep a list of the books we lent out.", 1],
    [0.617, "And the garage light stays on.", 2],
  ] as const) {
    test(`a wake scored ${score} heard as "${words}" is answered on try ${tries}`, async () => {
      const link = await runtime([words, words]);
      for (let i = 0; i < tries; i += 1) {
        link.send({ type: "wake", score, label: "edmund" });
        link.send({ type: "utterance", format: "wav", data: wav });
      }
      await until(() => link.enqueued.length > 0);

      expect(link.enqueued.map((m) => m.text)).toEqual([words]);
      expect(link.enqueued[0]!.endpointed).toBe(true);
    });
  }

  test("the model is started when the name is heard, before there are words", async () => {
    const link = await runtime([]);
    await until(() => link.prepared.length > 0);
    link.prepared.length = 0;
    link.send({ type: "wake", score: 0.5 });
    await until(() => link.prepared.length > 0);

    expect(link.prepared).toEqual(["mirror:pi-4 +15550100001"]);
    expect(link.enqueued).toHaveLength(0);
  });
});

function harness(heard: string[], synthesis: Promise<void> = Promise.resolve()) {
  const enqueued: InboundMessage[] = [];
  const overlays: Array<{ phase: string; detail?: string; messages?: Array<{ text: string }> }> =
    [];
  const audio: Array<{ id: string; text?: string }> = [];
  const interrupted: string[] = [];
  let followups = 0;
  const ok = async () => ({ delivered: true });
  const orchestrator = new MirrorOrchestrator({
    holdFirstChars: 12,
    config: {
      mirror: { session_key: "mirror:pi-4", followup_window: true },
      alerts: { operator_handle: "" },
    } as unknown as Config,
    pipeline: {
      enqueue: (_key: string, message: InboundMessage) => enqueued.push(message),
      cancelQueued: () => 0,
    } as unknown as SessionPipeline,
    bridge: {
      setOverlay: async (overlay: { phase: string }) => {
        overlays.push(overlay);
        return { delivered: true };
      },
      playAudio: async (payload: { text?: string }, id: string) => {
        audio.push({ id, text: payload.text });
        return { delivered: true };
      },
      requestFollowup: async () => {
        followups += 1;
        return { delivered: true };
      },
      resumeAudio: ok,
      stopAudio: ok,
    } as unknown as MirrorBridge,
    store: { upsertContent: () => ({}), removeContent: () => true } as unknown as MirrorStore,
    interruptModel: (reason) => {
      interrupted.push(reason);
      return true;
    },
    voice: {
      transcribe: async () => heard.shift() ?? "",
      synthesize: async () => {
        await synthesis;
        return { base64: "YXVkaW8=", format: "wav" as const };
      },
    },
    ackAfterMs: 60_000,
  });
  const say = async (id: string, wake: boolean) => {
    if (wake) orchestrator.onWake({ score: 0.6, label: "edmund" });
    await orchestrator.onUtterance("wav", id, {});
    await tick();
  };
  const finishPlaying = async () => {
    for (const item of audio) orchestrator.onAudioDone(false, item.id);
    await tick();
  };
  return {
    orchestrator,
    enqueued,
    overlays,
    audio,
    interrupted,
    say,
    finishPlaying,
    get followups() {
      return followups;
    },
  };
}

describe("saying the name again", () => {
  test("alone, it just listens for the rest: no error, no turn", async () => {
    const h = harness(["Hey Edmund.", "Hey Edmund.", "Hey Edmund, what time is it?"]);
    await h.say("one", true);
    await h.say("two", true);
    await h.say("three", true);

    expect(h.enqueued.map((m) => m.text)).toEqual(["what time is it?"]);
    expect(h.audio).toHaveLength(0);
    expect(h.followups).toBe(2);
    const shown = h.overlays.flatMap((o) => o.messages ?? []).map((m) => m.text);
    expect(shown.join(" ")).not.toContain("didn't catch");
  });

  test("while the answer is being made, the question is kept and answered once", async () => {
    const h = harness(["Hey Edmund, what time is it?", "Hey Edmund.", "Hey Edmund."]);
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    await h.say("two", true);
    await h.say("three", true);
    await h.orchestrator.deliver("Nine fifty.", "turn:one");
    await h.orchestrator.onTurnSettled("turn:one", "delivered");
    await tick();

    expect(h.enqueued).toHaveLength(1);
    expect(h.interrupted).toEqual([]);
    expect(h.audio.map((a) => a.text)).toEqual(["Nine fifty."]);
  });

  test("an answer that lands while the name is being checked waits, then is said", async () => {
    const h = harness(["Hey Edmund, what time is it?", "Hey Edmund."]);
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    h.orchestrator.onWake({ score: 0.6 });
    await h.orchestrator.deliver("Nine fifty.", "turn:one");
    await h.orchestrator.onTurnSettled("turn:one", "delivered");
    await tick();
    expect(h.audio).toHaveLength(0);
    await h.orchestrator.onUtterance("wav", "two", {});
    await tick();

    expect(h.audio.map((a) => a.text)).toEqual(["Nine fifty."]);
  });

  test("with the question repeated, the first is kept and answered once", async () => {
    for (const started of [true, false]) {
      const h = harness(["Hey Edmund, what time is it?", "Hey Edmund, what time is it?"]);
      await h.say("one", true);
      if (started) h.orchestrator.onTurnStarted("turn:one");
      await h.say("two", true);
      if (!started) h.orchestrator.onTurnStarted("turn:one");
      await h.orchestrator.deliver("Nine fifty.", "turn:one");
      await tick();

      expect(h.enqueued).toHaveLength(1);
      expect(h.interrupted).toEqual([]);
      expect(h.audio.map((a) => a.text)).toEqual(["Nine fifty."]);
    }
  });

  test("twice in one breath is still only the name", async () => {
    const h = harness(["Hey Edmund, what time is it?", "Hey Edmund. Hey Edmund."]);
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    await h.say("two", true);

    expect(h.enqueued).toHaveLength(1);
    expect(h.interrupted).toEqual([]);
  });

  test("while the speech is being made, the answer is not lost", async () => {
    let finish = () => {};
    const made = new Promise<void>((done) => {
      finish = done;
    });
    const h = harness(["Hey Edmund, what time is it?", "Hey Edmund."], made);
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    const delivered = h.orchestrator.deliver("Nine fifty.", "turn:one");
    h.orchestrator.onWake({ score: 0.6 });
    finish();
    await tick();
    expect(h.audio).toHaveLength(0);
    await h.orchestrator.onUtterance("wav", "two", {});
    await delivered;

    expect(h.audio.map((a) => a.text)).toEqual(["Nine fifty."]);
  });
});

describe("a second question", () => {
  async function answered(h: ReturnType<typeof harness>) {
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    await h.orchestrator.deliver("Nine fifty.", "turn:one");
    await h.orchestrator.onTurnSettled("turn:one", "delivered");
    await h.finishPlaying();
    expect(h.followups).toBe(1);
  }

  test("inside the follow-up window starts a turn without the name", async () => {
    const h = harness(["Edmund, what time is it?", "and what's the weather like tomorrow"]);
    await answered(h);
    await h.say("two", false);

    expect(h.enqueued).toHaveLength(2);
  });

  test("just after the window lapses is heard like the first", async () => {
    const h = harness(["Edmund, what time is it?", "Edwin, what's the weather like tomorrow"]);
    await answered(h);
    h.orchestrator.onListenTimeout({ followup: true });
    await tick();
    await h.say("two", true);

    expect(h.enqueued.map((m) => m.text)[1]).toBe("Edwin, what's the weather like tomorrow");
  });
});

describe("what the glass shows while waiting", () => {
  test("one waiting state until the first words, and none after", async () => {
    const h = harness(["Edmund, how is the print"]);
    await h.say("one", true);
    h.orchestrator.onTurnStarted("turn:one");
    h.orchestrator.onModelPhase("turn:one", "thinking");
    h.orchestrator.onModelPhase("turn:one", "working", "checking the printer");
    await tick();
    h.orchestrator.onModelPhase("turn:one", "responding");
    await tick();
    const before = h.overlays.length;
    expect(new Set(h.overlays.map((o) => o.phase))).toEqual(new Set(["thinking"]));
    expect(h.overlays.some((o) => o.detail === "checking the printer")).toBe(true);

    h.orchestrator.onModelTextDelta("turn:one", "Sixty two percent done. And then some more.");
    await tick();
    h.orchestrator.onModelPhase("turn:one", "working", "checking the printer");
    h.orchestrator.onModelPhase("turn:one", "thinking");
    await tick();

    expect(h.audio).toHaveLength(1);
    const after = h.overlays.slice(before).map((o) => o.phase);
    const spoken = after.indexOf("responding");
    expect(spoken).toBeGreaterThanOrEqual(0);
    expect(new Set(after.slice(spoken))).toEqual(new Set(["responding"]));
  });
});

describe("closings", () => {
  test("a goodbye in two pieces needs no model", async () => {
    const h = harness(["It's good. I'll talk to you later."]);
    await h.say("one", false);

    expect(h.enqueued).toHaveLength(0);
    expect(h.overlays.at(-1)?.phase).toBe("idle");
  });

  test("a short reply ending in a farewell closes the listening window", async () => {
    const h = harness(["Just making tea. Bye!"]);
    await h.say("one", false);
    expect(h.enqueued).toHaveLength(0);
    expect(h.followups).toBe(0);
    expect(h.overlays.at(-1)?.phase).toBe("idle");
  });

  test("a request that only sounds polite is still a request", () => {
    for (const words of [
      "It's good. What time is it?",
      "I'll talk to Sarah later, remind me",
      "Thanks. Turn the lights off.",
      "that's great",
      "7:30, thanks.",
      "Tell the group bye",
      "Start a timer called bye bye",
      "Say this. Goodbye.",
      "How late is it? Bye.",
      "2 + 2? Thanks.",
    ])
      expect(isClosing(words)).toBe(false);
    for (const words of ["Okay, I'll see you tomorrow.", "All good, bye", "Cool. Goodnight."])
      expect(isClosing(words)).toBe(true);
  });
});

describe("the first sentence", () => {
  test("goes as soon as a few words show it is no lead-in", () => {
    const stream = new ReplyStream(12);
    expect(stream.push("Going well. ")).toEqual([]);
    expect(stream.push("Quiet night here")).toEqual(["Going well."]);
  });

  test("a lead-in to a tool call is still held", () => {
    expect(new ReplyStream().push("Sure. Let me check the forecast for you. ")).toEqual([]);
  });
});

describe("no typing delay for a microphone", () => {
  test("an ended spoken turn is handed over at once", async () => {
    const batches: number[] = [];
    const pipeline = new SessionPipeline({
      debounceMs: 5_000,
      locks: new SessionLocks(),
      handler: async (_key, batch) => void batches.push(batch.length),
    });
    pipeline.enqueue("mirror:pi-4", {
      text: "what time is it",
      attachments: [],
      fromHandle: "x",
      endpointed: true,
    } as unknown as InboundMessage);
    await tick();

    expect(batches).toEqual([1]);
  });
});

describe("a worker started ahead of its turn", () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-claude-ahead-"));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-claude-resume.ts")}" "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const spawn = (...thread: string[]) => ({
    argv: thread,
    env: { ...(process.env as Record<string, string>), PATH: `${bin}:${process.env.PATH}` },
    cwd: bin,
    perTurnIdleMs: 30_000,
    sessionKey: "mirror:pi-4",
  });
  const message = { role: "user", content: [{ type: "text", text: "hi" }] };
  const stdinPayload = `${JSON.stringify({ type: "user", message })}\n`;
  const payload = { stdinPayload, onTyping: () => {} } as never;
  function pool() {
    const made = new WorkerPool({ maxWorkers: 2, idleEvictMs: 60_000, perTurnIdleMs: 30_000 });
    cleanup.push(() => made.stop());
    return made;
  }
  const run = async (from: WorkerPool, ...thread: string[]) => {
    const argv = ["--replay-user-messages", ...thread];
    const session = { sessionKey: "mirror:pi-4", rebindKey: "k" };
    const result = await from.run({ ...session, spawn: spawn(...argv), payload });
    expect(result.ok).toBe(true);
  };
  const ahead = (into: WorkerPool, ...thread: string[]) => {
    const argv = ["--replay-user-messages", ...thread];
    into.prepare({ sessionKey: "mirror:pi-4", rebindKey: "k", spawn: spawn(...argv) });
  };

  test("is the one a new thread's first turn uses", async () => {
    const p = pool();
    ahead(p, "--session-id", "a");
    ahead(p, "--session-id", "b");
    await run(p, "--session-id", "c");

    expect(p.getStats()).toMatchObject({ hits: 1, misses: 0 });
  });

  test("for a new thread is dropped when the turn resumes an old one", async () => {
    const p = pool();
    ahead(p, "--session-id", "a");
    await run(p, "--resume", "old");

    expect(p.getStats()).toMatchObject({ hits: 0, misses: 1 });
  });

  test("never stands in for a new thread once it has had a turn", async () => {
    const p = pool();
    ahead(p, "--resume", "old");
    await run(p, "--resume", "old");
    await run(p, "--session-id", "new");

    expect(p.getStats()).toMatchObject({ hits: 1, misses: 1 });
  });

  test("is dropped when the turn is on another thread, or has another prompt", async () => {
    const p = pool();
    ahead(p, "--resume", "one");
    await run(p, "--resume", "two");
    const q = pool();
    ahead(q, "--resume", "one", "--append-system-prompt", "before the edit");
    await run(q, "--resume", "one", "--append-system-prompt", "after it");

    expect(p.getStats()).toMatchObject({ hits: 0, misses: 1 });
    expect(q.getStats()).toMatchObject({ hits: 0, misses: 1 });
  });

  test("makes room before a conversation does", async () => {
    const p = pool();
    await run(p, "--session-id", "kept");
    await Bun.sleep(5);
    p.prepare({ sessionKey: "unused", rebindKey: "k", spawn: spawn("--session-id", "x") });

    expect(await p.evictLruIdle()).toBe("unused");
  });
});
