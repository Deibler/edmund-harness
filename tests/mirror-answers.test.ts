import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Acknowledgements } from "../integrations/mirror/src/acknowledge.ts";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import type { Config } from "../src/config/config.ts";
import { pipeline } from "../src/security/watch/bus.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const S1 = "The forecast is clear through Sunday.";
const S2 = "Highs reach the upper seventies and the nights stay mild.";
const S3 = "Rain arrives on Monday afternoon, so move the chairs in.";
const S4 = "The week after that looks dry and a little cooler overall.";
const S5 = "Nothing else on the radar needs your attention today.";

type Overlay = {
  phase: string;
  detail?: string;
  messages?: Array<{ role: string; text: string; final: boolean }>;
};

type Audio = {
  id: string;
  said: string;
  text?: string;
  caption?: string;
  captionFrom?: number;
  messageId?: string;
};

const open: Array<ReturnType<typeof rig>> = [];
afterEach(() => {
  for (const item of open.splice(0)) item.orchestrator.closeConversation("test over");
});

function rig(
  transcripts: string[] = [],
  options: {
    ackAfterMs?: number;
    local?: string | null;
    unsure?: boolean;
    synthMs?: number;
    failStt?: boolean;
  } = {},
) {
  const audio: Audio[] = [];
  const overlays: Overlay[] = [];
  const enqueued: string[] = [];
  const stops: string[] = [];
  const made: string[] = [];
  const counts = { followups: 0, hosted: 0, local: 0 };
  const queue = [...transcripts];
  const bridge = {
    async setOverlay(overlay: Overlay) {
      overlays.push(overlay);
      return { delivered: true };
    },
    async playAudio(payload: Omit<Audio, "id" | "said"> & { base64: string }, id: string) {
      audio.push({ ...payload, id, said: Buffer.from(payload.base64, "base64").toString() });
      return { delivered: true };
    },
    async requestFollowup() {
      counts.followups += 1;
      return { delivered: true };
    },
    async resumeAudio() {
      return { delivered: true };
    },
    async stopAudio(reason?: string) {
      stops.push(reason ?? "");
      return { delivered: true };
    },
  } as unknown as MirrorBridge;
  const orchestrator = new MirrorOrchestrator({
    // These are about the queue, so the first sentence is not held long.
    holdFirstChars: 12,
    config: {
      mirror: {
        session_key: "mirror:pi-4",
        followup_window: true,
        default_ttl_seconds: 300,
        unsure_wakes: options.unsure ?? false,
      },
      contacts: [{ name: "Quimby Ash", handles: ["x"] }],
      alerts: { operator_handle: "" },
    } as unknown as Config,
    pipeline: {
      enqueue: (_key: string, message: { text: string }) => enqueued.push(message.text),
      cancelQueued: () => 0,
    } as unknown as SessionPipeline,
    bridge,
    store: { upsertContent() {}, removeContent() {} } as unknown as MirrorStore,
    interruptModel: () => true,
    ackAfterMs: options.ackAfterMs ?? 60_000,
    voice: {
      transcribe: async () => {
        counts.hosted += 1;
        if (options.failStt) throw new Error("no recognizer");
        return queue.shift() ?? "";
      },
      transcribeLocal: async () => {
        counts.local += 1;
        return options.local === undefined ? null : options.local;
      },
      // The "sound" is the text itself, so a test can read what was said.
      synthesize: async (text: string) => {
        made.push(text);
        if (options.synthMs) await Bun.sleep(options.synthMs);
        return { base64: Buffer.from(text).toString("base64"), format: "wav" as const };
      },
    },
  });
  let played = 0;
  const it = {
    orchestrator,
    audio,
    overlays,
    enqueued,
    made,
    stops,
    counts,
    said: () => audio.map((item) => item.said),
    /** Play everything handed to the screen, including what that releases. */
    async drain() {
      for (let round = 0; round < 40; round += 1) {
        await Bun.sleep(2);
        const next = audio[played];
        if (!next) continue;
        played += 1;
        orchestrator.onAudioDone(false, next.id, undefined, { queuedMs: 5, playedMs: 100 });
      }
    },
    async ask(text = "Edmund, what is the weather", turn = "turn:one") {
      queue.push(text);
      const before = enqueued.length;
      await orchestrator.onUtterance("wav", `utterance:${turn}`);
      if (enqueued.length > before) orchestrator.onTurnStarted(turn);
    },
    async finish(reply: string, turn = "turn:one") {
      const result = await orchestrator.deliver(reply, turn);
      await orchestrator.onTurnSettled(turn, "delivered");
      return result;
    },
    lastAssistant: () =>
      overlays.at(-1)?.messages?.findLast((message) => message.role === "assistant"),
  };
  open.push(it);
  return it;
}

const write = (r: ReturnType<typeof rig>, text: string, turn = "turn:one") => {
  for (const piece of text.match(/.{1,7}/gs) ?? []) r.orchestrator.onModelTextDelta(turn, piece);
};

describe("speaking while the model writes", () => {
  test("starts before the turn ends, then says the rest once, in order", async () => {
    const r = rig();
    await r.ask();
    write(r, `${S1} ${S2}`);
    await Bun.sleep(5);
    expect(r.said()).toEqual([S1]);

    write(r, ` ${S3}`);
    await r.finish(`${S1} ${S2} ${S3}`);
    await r.drain();
    expect(r.said().join(" ")).toBe(`${S1} ${S2} ${S3}`);
    const full = `${S1} ${S2} ${S3}`;
    for (const item of r.audio) {
      expect(full.startsWith(item.caption!)).toBe(true);
      expect(item.messageId).toBe("assistant:turn:one");
    }
    expect(r.audio.at(-1)?.text).toBe(full);
    expect(r.audio[1]!.captionFrom).toBe(r.audio[0]!.caption!.length);
    expect(r.counts.followups).toBe(1);
    expect(r.lastAssistant()).toMatchObject({ text: full, final: true });
  });

  test("a reply of one short sentence is said once, when it is delivered", async () => {
    const r = rig();
    await r.ask();
    write(r, "It is noon.");
    await Bun.sleep(5);
    expect(r.said()).toEqual([]);
    await r.finish("It is noon.");
    await r.drain();
    expect(r.said()).toEqual(["It is noon."]);
  });

  test("what was written before a tool call is not said", async () => {
    const r = rig();
    await r.ask();
    write(r, "Your calendar needs a look first.");
    r.orchestrator.onModelPhase("turn:one", "working", "reading your calendar");
    write(r, `\n\n${S1} ${S2}`);
    await r.finish(`${S1} ${S2}`);
    await r.drain();
    expect(r.said().join(" ")).toBe(`${S1} ${S2}`);
  });

  test("sentences still queued when a tool starts are never said", async () => {
    const r = rig([], { synthMs: 20 });
    await r.ask();
    write(r, `${S1} ${S2} ${S3} ${S4}`);
    r.orchestrator.onModelPhase("turn:one", "working", "updating the screen");
    await r.finish(S5);
    await Bun.sleep(80);
    await r.drain();
    await Bun.sleep(60);
    await r.drain();
    const all = r.said().join(" ");
    expect(all).not.toContain(S2);
    expect(all).not.toContain(S3);
    expect(all).toContain(S5);
  });

  test("a turn that fails halfway says no more and says so", async () => {
    const r = rig([], { synthMs: 15 });
    await r.ask();
    write(r, `${S1} ${S2} ${S3} ${S4}`);
    await r.orchestrator.onTurnSettled("turn:one", "error");
    await Bun.sleep(60);
    await r.drain();
    expect(r.said()).toEqual(["Sorry, that didn't work."]);
    expect(r.lastAssistant()).toMatchObject({ text: "Sorry, that didn't work.", final: true });
  });

  test("a turn cut off from outside says so, and no more of it", async () => {
    const r = rig([], { synthMs: 15 });
    await r.ask();
    write(r, `${S1} ${S2} ${S3}`);
    await r.orchestrator.onTurnSettled("turn:one", "interrupted");
    await Bun.sleep(60);
    expect(r.said()).toEqual(["Sorry, I got cut off before I finished that."]);
  });

  test("calling it off for something else drops everything not yet said", async () => {
    const r = rig();
    await r.ask();
    write(r, `${S1} ${S2} ${S3} ${S4} ${S5}`);
    await Bun.sleep(5);
    const before = r.said().length;
    r.orchestrator.onWake({ score: 0.9 });
    await r.ask("Edmund, never mind that, show me the radar", "turn:two");
    await r.drain();
    expect(r.said().length).toBe(before);
    expect(r.stops).toEqual(["user interjected"]);
    write(r, `${S5} ${S4}`, "turn:one");
    await r.drain();
    expect(r.said().length).toBe(before);
  });

  test("a sentence still being synthesized when interrupted is never sent", async () => {
    const r = rig([], { synthMs: 25 });
    await r.ask();
    write(r, `${S1} ${S2}`);
    await r.ask("Edmund, never mind the weather, show the radar", "turn:two");
    await Bun.sleep(60);
    expect(r.said()).toEqual([]);
  });

  test("a false wake mid-reply holds the sentences and then says them", async () => {
    const r = rig();
    await r.ask("Edmund, what is the weather");
    write(r, `${S1} ${S2}`);
    await Bun.sleep(5);
    r.orchestrator.onWake();
    write(r, ` ${S3} ${S4}`);
    await Bun.sleep(10);
    expect(r.said()).toEqual([S1]);
    // The recording turns out to be nothing anyone said to it.
    await r.ask("so anyway", "turn:false");
    await r.finish(`${S1} ${S2} ${S3} ${S4}`);
    await r.drain();
    expect(r.said().join(" ")).toBe(`${S1} ${S2} ${S3} ${S4}`);
  });

  test("a silent final reply drops sentences still waiting", async () => {
    const r = rig([], { synthMs: 20 });
    await r.ask();
    write(r, `${S1} ${S2} ${S3}`);
    await r.orchestrator.onTurnSettled("turn:one", "silent");
    await Bun.sleep(80);
    await r.drain();
    expect(r.said().length).toBeLessThanOrEqual(1);
  });

  test("says nothing the security watch refuses", async () => {
    const watch = spyOn(pipeline, "outgoing").mockImplementation(
      (_key, text) => ({ allow: !text.includes("Rain") }) as ReturnType<typeof pipeline.outgoing>,
    );
    try {
      const r = rig();
      await r.ask();
      write(r, `${S1} ${S2} ${S3} ${S4} ${S5}`);
      await Bun.sleep(10);
      await r.drain();
      expect(r.said().join(" ")).not.toContain("Rain");
      expect(r.said().join(" ")).not.toContain(S4);
    } finally {
      watch.mockRestore();
    }
  });

  test("hands the screen only a few at a time and joins what piles up", async () => {
    const r = rig();
    await r.ask();
    const all = [S1, S2, S3, S4, S5, S1, S2, S3, S4, S5];
    const long = all.join(" ");
    for (const sentence of all) {
      write(r, `${sentence} `);
      await Bun.sleep(3);
    }
    expect(r.audio.length).toBe(3);
    await r.finish(long);
    await r.drain();
    expect(r.said().join(" ")).toBe(long);
    expect(r.audio.length).toBeLessThan(10);
  });
});

describe("no dead air", () => {
  const lines =
    /^(One second|Just a moment|Give me a moment|Let me look|Let me check|Looking now)\./;

  test("says one short line, once, and shows it on the glass", async () => {
    const r = rig([], { ackAfterMs: 15 });
    await r.ask();
    await Bun.sleep(30);
    expect(r.said()).toHaveLength(1);
    expect(r.said()[0]).toMatch(lines);
    expect(r.audio[0]!.text).toBeUndefined();
    expect(r.audio[0]!.messageId).toBeUndefined();
    expect(r.overlays.at(-1)).toMatchObject({ phase: "thinking", detail: "one moment" });
    await r.drain();
    r.orchestrator.onModelPhase("turn:one", "working", "searching the web");
    await Bun.sleep(30);
    expect(r.said()).toHaveLength(1);
    await r.finish(S1);
    await r.drain();
    expect(r.said().slice(1)).toEqual([S1]);
  });

  test("lines are made at start, one at a time, and give way to a request", async () => {
    let running = 0;
    let most = 0;
    let idle = true;
    const made: string[] = [];
    const acks = new Acknowledgements(async (text) => {
      most = Math.max(most, ++running);
      await Bun.sleep(2);
      running -= 1;
      made.push(text);
      return text;
    });
    await acks.prepare(() => idle);
    expect([made.length, most]).toEqual([6, 1]);
    const busy = new Acknowledgements(async (text) => {
      made.push(text);
      idle = false;
      return text;
    });
    await busy.prepare(() => idle);
    expect(made).toHaveLength(7);
  });

  test("nothing is synthesized ahead of the transcription", async () => {
    const r = rig();
    r.orchestrator.onWake({ score: 0.9 });
    await r.ask();
    expect(r.made).toEqual([]);
  });

  test("a slow tool gets the line at once", async () => {
    const r = rig();
    await r.ask();
    r.orchestrator.onModelPhase("turn:one", "working", "searching the web");
    await Bun.sleep(5);
    expect(r.said()[0]).toMatch(/^(Let me look|Let me check|Looking now)\./);
  });

  test("a quick tool waits for the usual delay", async () => {
    const r = rig();
    await r.ask();
    r.orchestrator.onModelPhase("turn:one", "working", "updating the screen");
    await Bun.sleep(5);
    expect(r.said()).toEqual([]);
  });

  test("says nothing extra while the answer is being written", async () => {
    const r = rig([], { ackAfterMs: 10 });
    await r.ask();
    write(r, "It is seventy two degrees");
    await Bun.sleep(35);
    expect(r.said()).toEqual([]);
    expect(r.overlays.map((overlay) => overlay.detail)).not.toContain("one moment");
  });

  test("drops a line that is still being made when the turn ends", async () => {
    const r = rig([], { ackAfterMs: 5, synthMs: 40 });
    await r.ask();
    await Bun.sleep(15);
    await r.orchestrator.onTurnSettled("turn:one", "silent");
    await Bun.sleep(60);
    expect(r.said()).toEqual([]);
  });

  test("says nothing extra once the answer is out", async () => {
    const r = rig([], { ackAfterMs: 15 });
    await r.ask();
    await r.finish(S1);
    await Bun.sleep(30);
    await r.drain();
    expect(r.said()).toEqual([S1]);
  });

  test("says nothing after being told to stop", async () => {
    const r = rig([], { ackAfterMs: 15 });
    await r.ask();
    await r.ask("Edmund, stop", "turn:two");
    await Bun.sleep(30);
    expect(r.said()).toEqual([]);
  });
});

describe("saying when it failed", () => {
  test("nothing heard after a sure wake just keeps listening", async () => {
    const r = rig([""]);
    r.orchestrator.onWake({ score: 0.9 });
    await r.orchestrator.onUtterance("wav", "utterance:blank");
    expect(r.said()).toEqual([]);
    expect(r.lastAssistant()).toBeUndefined();
  });

  test("a false wake is not spoken to, only shown a short sign", async () => {
    const r = rig(["what"]);
    r.orchestrator.onWake();
    await r.orchestrator.onUtterance("wav", "utterance:false");
    expect(r.lastAssistant()).toMatchObject({ text: "Didn't catch that." });
    expect(r.said()).toEqual([]);
  });

  test("a transcriber failure shows before anything is synthesized", async () => {
    const r = rig([], { failStt: true, synthMs: 40 });
    const pending = r.orchestrator.onUtterance("wav", "utterance:fail");
    await Bun.sleep(5);
    expect(r.lastAssistant()?.text).toContain("I didn't catch that");
    await pending;
  });
});

describe("the follow-up window", () => {
  async function answered(r: ReturnType<typeof rig>, reply = S1) {
    await r.ask();
    await r.finish(reply);
    await r.drain();
  }

  test("a stray scrap starts no turn, keeps listening once, then closes", async () => {
    const r = rig();
    await answered(r);
    await r.ask("and then the", "turn:two");
    expect(r.enqueued).toHaveLength(1);
    expect(r.counts.followups).toBe(2);
    await r.ask("um", "turn:three");
    expect(r.counts.followups).toBe(2);
    expect(r.overlays.at(-1)).toEqual({ phase: "idle" });
  });

  test("a real follow-up runs", async () => {
    const r = rig();
    await answered(r);
    await r.ask("what about tomorrow", "turn:two");
    expect(r.enqueued.at(-1)).toBe("what about tomorrow");
  });

  test("after a question, even a scrap is an answer", async () => {
    const r = rig();
    await answered(r, "Should I put the radar up?");
    await r.ask("and then the", "turn:two");
    expect(r.enqueued).toHaveLength(2);
  });

  test("talk addressed to someone in the house is left alone", async () => {
    const r = rig();
    await answered(r);
    await r.ask("Quimby, did you feed the cat", "turn:two");
    expect(r.enqueued).toHaveLength(1);
  });
});

describe("unsure wakes", () => {
  let recordings = 0;
  async function unsure(r: ReturnType<typeof rig>) {
    r.orchestrator.onWake({ score: 0.21, unsure: true });
    recordings += 1;
    await r.orchestrator.onUtterance("wav", `utterance:unsure:${recordings}`, { unsure: true });
  }

  test("are off by default and leave no trace on the glass", async () => {
    const r = rig();
    await unsure(r);
    expect(r.counts).toMatchObject({ local: 0, hosted: 0 });
    expect(r.overlays).toEqual([]);
    expect(r.enqueued).toEqual([]);
  });

  test("never reach a hosted recognizer, even without local speech", async () => {
    const r = rig([], { unsure: true, local: null });
    await unsure(r);
    expect(r.counts).toMatchObject({ local: 1, hosted: 0 });
    expect(r.overlays).toEqual([]);
  });

  test("are dropped and counted unless they open with the name", async () => {
    const log = spyOn(console, "log");
    const r = rig([], { unsure: true, local: "we told Edmund about it" });
    await unsure(r);
    await unsure(r);
    const lines = log.mock.calls.map(String).filter((line) => line.includes("attempt"));
    log.mockRestore();
    expect(r.overlays).toEqual([]);
    expect(r.enqueued).toEqual([]);
    expect(lines.at(-1)).toContain("outcome=unsure_dropped why=no_name");
    expect(lines.at(-1)).toContain("unsure_dropped_total=2");
    expect(lines.join()).not.toContain("told");
  });

  test("run like any request when they do open with it", async () => {
    const r = rig([], { unsure: true, local: "Edmund, what time is it" });
    await unsure(r);
    expect(r.enqueued).toEqual(["what time is it"]);
    expect(r.counts.hosted).toBe(0);
  });

  test("do not disturb a reply being said", async () => {
    const r = rig([], { unsure: true, local: "background chatter" });
    await r.ask();
    write(r, `${S1} ${S2}`);
    await Bun.sleep(5);
    await unsure(r);
    await r.finish(`${S1} ${S2}`);
    await r.drain();
    expect(r.said().join(" ")).toBe(`${S1} ${S2}`);
    expect(r.stops).toEqual([]);
  });
});

describe("one line per attempt", () => {
  async function logged(run: () => Promise<void>) {
    const log = spyOn(console, "log");
    try {
      await run();
      return log.mock.calls.map(String).filter((line) => line.includes("[mirror] attempt "));
    } finally {
      log.mockRestore();
    }
  }

  test("times an answered request without any of its words", async () => {
    const r = rig();
    const answered = await logged(async () => {
      r.orchestrator.onWake({ score: 0.82 });
      await r.ask("Edmund, tell me the secret plan");
      await r.finish(S1);
      await r.drain();
    });
    expect(answered).toHaveLength(1);
    for (const field of [
      "outcome=answered",
      "from=wake",
      "wake=0.82",
      "stt=",
      "model_start=+",
      "first_sentence=+",
      "first_sound=+",
      "play_start=+",
      "play_end=+",
    ]) {
      expect(answered[0]).toContain(field);
    }
    expect(answered[0]).not.toContain("secret");
    expect(answered[0]).not.toContain("forecast");
  });

  test("records how the recording closed", async () => {
    const r = rig([""]);
    const lines = await logged(async () => {
      r.orchestrator.onWake({ score: 0.9 });
      await r.orchestrator.onUtterance(wav(), "utterance:one", {
        closed: "silence",
        quietMs: 600,
        atMs: Date.now() - 30,
      });
    });
    expect(lines[0]).toContain("closed=silence");
    expect(lines[0]).toContain("speech_ended=600ms_before_upload");
    expect(lines[0]).toContain("capture=1.0s");
    expect(lines[0]).toContain("upload=");
  });

  test("records why the others ended", async () => {
    const r = rig(["what"]);
    const lines = await logged(async () => {
      r.orchestrator.onWake();
      await r.orchestrator.onUtterance("wav", "utterance:false");
      r.orchestrator.onWake({ score: 0.9 });
      r.orchestrator.onListenTimeout();
      await r.ask("Edmund, start something", "turn:two");
      await r.ask("Edmund, stop", "turn:three");
      await r.ask("Edmund, start again", "turn:four");
      await r.orchestrator.onTurnSettled("turn:four", "error");
    });
    const all = lines.join("\n");
    expect(all).toContain("outcome=not_for_me why=false_wake");
    expect(all).toContain("outcome=not_caught why=no_speech");
    expect(all).toContain("outcome=cancelled why=stop");
    expect(all).toContain("outcome=failed why=model");
  });
});

/** Half a second of tone and half a second of quiet, as the screen records. */
function wav(): string {
  const rate = 16_000;
  const data = Buffer.alloc(rate * 2);
  for (let i = 0; i < rate / 2; i += 1) data.writeInt16LE(i % 2 ? 8_000 : -8_000, i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.write("WAVE", 8);
  header.writeUInt32LE(rate, 24);
  header.writeUInt16LE(16, 34);
  return Buffer.concat([header, data]).toString("base64");
}
