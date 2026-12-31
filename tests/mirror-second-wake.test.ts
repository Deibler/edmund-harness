import { describe, expect, test } from "bun:test";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import type { Config } from "../src/config/config.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

/**
 * A second wake that arrives while the first recording is still being heard.
 * The Pi's gate is open for it, so nothing about the first may close that gate,
 * end the wake or draw over it.
 */
function make() {
  const hearing: Array<(words: string) => void> = [];
  const enqueued: string[] = [];
  const overlays: string[] = [];
  const counts = { resumes: 0, followups: 0 };
  // The Pi's half: a wake opens the gate; an upload or a resume closes it.
  const pi = { gate: false };
  const playing: string[] = [];
  const bridge = {
    async setOverlay(overlay: { phase: string }) {
      overlays.push(overlay.phase);
      return { delivered: true };
    },
    async playAudio(_payload: unknown, id: string) {
      playing.push(id);
      return { delivered: true };
    },
    async requestFollowup() {
      counts.followups += 1;
      return { delivered: true };
    },
    async resumeAudio() {
      counts.resumes += 1;
      pi.gate = false;
      return { delivered: true };
    },
    async stopAudio() {
      return { delivered: true };
    },
  } as unknown as MirrorBridge;
  const orchestrator = new MirrorOrchestrator({
    config: {
      mirror: { session_key: "mirror:pi-4", followup_window: true, default_ttl_seconds: 300 },
      alerts: { operator_handle: "" },
    } as Config,
    pipeline: {
      enqueue: (_key: string, message: { text: string }) => enqueued.push(message.text),
      cancelQueued: () => 0,
    } as unknown as SessionPipeline,
    bridge,
    store: {
      upsertContent: (c: unknown) => c,
      removeContent: () => true,
    } as unknown as MirrorStore,
    voice: {
      transcribe: () => new Promise<string>((resolve) => hearing.push(resolve)),
      synthesize: async () => ({ base64: "YXVkaW8=", format: "wav" }),
    },
  });
  let n = 0;
  const wake = (score = 0.6) => {
    pi.gate = true;
    orchestrator.onWake({ score, label: "edmund" });
  };
  /** The Pi uploads what it recorded; false is its 409. */
  const upload = () => {
    if (!pi.gate) return false;
    pi.gate = false;
    void orchestrator.onUtterance("wav", `u${++n}`);
    return true;
  };
  const heard = async (index: number, words: string) => {
    hearing[index]!(words);
    await Bun.sleep(5);
  };
  /** The mirror says something; the returned call is the screen ending the clip. */
  const speak = async () => {
    wake();
    upload();
    await heard(hearing.length - 1, "Edmund, how is the soup?");
    enqueued.length = 0;
    await orchestrator.speak("The soup is nearly ready.", "tool");
    const id = playing.at(-1);
    if (!id) throw new Error("nothing is playing");
    return () => orchestrator.onAudioDone(false, id);
  };
  return { orchestrator, wake, upload, heard, speak, enqueued, overlays, counts, pi };
}

const TALK = "So I told them we would be there by six.";
const ECHO = "And you can turn it off.";

describe("a second wake while the first is still being heard", () => {
  for (const [name, first] of [
    ["overheard talk", TALK],
    ["only the name", "Edmund."],
    ["no words", ""],
  ] as const) {
    test(`is kept when the first turns out to be ${name}`, async () => {
      const m = make();
      m.wake(0.9);
      expect(m.upload()).toBe(true);
      m.wake();
      await Bun.sleep(5);
      await m.heard(0, first);
      // The gate is still open and the screen still says it is listening.
      expect(m.upload()).toBe(true);
      expect(m.counts.followups).toBe(0);
      await m.heard(1, "Edmund, what time is it?");
      expect(m.enqueued).toEqual(["what time is it?"]);
    });
  }

  test("is judged as a wake when the first was a real question", async () => {
    const m = make();
    m.wake();
    m.upload();
    m.wake();
    await m.heard(0, "Edmund, what is on the list?");
    // Both are Edmund's to handle: the first is asked, and the gate stays open.
    expect(m.enqueued).toEqual(["what is on the list?"]);
    expect(m.upload()).toBe(true);
    await m.heard(1, TALK);
    expect(m.enqueued).toEqual(["what is on the list?"]);
  });

  test("the name again does not cost the first question", async () => {
    const m = make();
    m.wake();
    m.upload();
    m.wake();
    await m.heard(0, "Edmund, what is on the list?");
    expect(m.upload()).toBe(true);
    await m.heard(1, "Edmund.");
    expect(m.enqueued).toEqual(["what is on the list?"]);
    expect(m.overlays.at(-1)).toBe("thinking");
  });

  test("recordings are acted on in the order they were made", async () => {
    const m = make();
    m.wake();
    m.upload();
    m.wake();
    m.upload();
    // The second is heard first; it still comes after the first.
    await m.heard(1, "Edmund, and tomorrow?");
    expect(m.enqueued).toEqual([]);
    await m.heard(0, "Edmund, what is the weather?");
    expect(m.enqueued).toEqual(["what is the weather?", "and tomorrow?"]);
  });

  test("a follow-up still being heard leaves a new wake alone", async () => {
    const m = make();
    m.wake();
    m.upload();
    await m.heard(0, "Edmund, what is the weather?");
    // The follow-up window: an upload with no wake before it.
    m.pi.gate = true;
    m.upload();
    m.wake();
    await m.heard(1, "mm");
    expect(m.upload()).toBe(true);
    await m.heard(2, "Edmund, set a timer.");
    expect(m.enqueued.at(-1)).toBe("set a timer.");
  });

  test("stop stops, and leaves the new wake listening", async () => {
    const m = make();
    m.wake();
    m.upload();
    m.wake();
    await m.heard(0, "Edmund, stop.");
    expect(m.upload()).toBe(true);
    await m.heard(1, "Edmund, what time is it?");
    expect(m.enqueued).toEqual(["what time is it?"]);
  });
});

describe("its own voice coming back as 'And you ...'", () => {
  test("does not wake it while it is speaking, at any score", async () => {
    const m = make();
    await m.speak();
    for (const [i, words] of [ECHO, "And, and you're all set.", ECHO].entries()) {
      m.wake(0.97);
      m.upload();
      await m.heard(i + 1, words);
    }
    expect(m.enqueued).toEqual([]);
  });

  test("nor just after it stopped", async () => {
    const m = make();
    const done = await m.speak();
    done();
    m.wake(0.9);
    m.upload();
    await m.heard(1, ECHO);
    expect(m.enqueued).toEqual([]);
  });

  test("wakes it once the room has gone quiet", async () => {
    const m = make();
    const done = await m.speak();
    done();
    await Bun.sleep(1_100);
    m.wake();
    m.upload();
    await m.heard(1, "And you can set a timer.");
    expect(m.enqueued.length).toBe(1);
  });

  for (const words of [
    "Hey Edmund, set a timer.",
    "And Edmund, set a timer.",
    "And what time is it?",
  ]) {
    test(`still lets "${words}" cut in`, async () => {
      const m = make();
      await m.speak();
      m.wake();
      m.upload();
      await m.heard(1, words);
      expect(m.enqueued.length).toBe(1);
    });
  }
});
