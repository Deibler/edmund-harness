import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import { spokenForm } from "../integrations/mirror/src/reply-stream.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import { wakeVerdict } from "../integrations/mirror/src/utterance.ts";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import type { Config } from "../src/config/config.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const cleanup: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  for (const done of cleanup.splice(0)) done();
});

const DEADLINE_MS = 250;

/** The mirror with a recognizer the test answers by hand. */
function make(opts: { layoutDelayMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mirror-queue-"));
  const store = new MirrorStore(dir);
  // A screen that takes its time saying that nothing asked for is on it.
  const screen = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      await Bun.sleep(opts.layoutDelayMs ?? 0);
      const report = {
        revision: 1_000_000,
        page: "home",
        width: 1080,
        height: 1920,
        conversation: false,
        items: [],
      };
      return Response.json({ ok: true, screens: 1, report });
    },
  });
  cleanup.push(() => {
    screen.stop(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const hearing: Array<{ say: (words: string) => void; fail: () => void }> = [];
  const enqueued: string[] = [];
  const said: string[] = [];
  /** What the model was told, in the order it was told. */
  const model: string[] = [];
  const voice = { broken: "", ready: Promise.resolve() };
  const pi = { gate: false, stops: [] as string[], sending: Promise.resolve() };
  const bridge = {
    async setOverlay() {
      return { delivered: true };
    },
    async playAudio(payload: { base64: string }) {
      said.push(Buffer.from(payload.base64, "base64").toString());
      await pi.sending;
      return { delivered: true };
    },
    async requestFollowup() {
      return { delivered: true };
    },
    async resumeAudio() {
      pi.gate = false;
      return { delivered: true };
    },
    async stopAudio(reason: string) {
      pi.stops.push(reason);
      return { delivered: true };
    },
  } as unknown as MirrorBridge;
  const orchestrator = new MirrorOrchestrator({
    config: {
      paths: { data_dir: dir },
      mirror: {
        host: "127.0.0.1",
        port: screen.port,
        token: "queue-test-token-000000",
        session_key: "mirror:pi-4",
        followup_window: true,
        default_ttl_seconds: 300,
      },
      alerts: { operator_handle: "" },
    } as unknown as Config,
    pipeline: {
      enqueue: (_key: string, message: { text: string }) => {
        model.push("ask");
        return enqueued.push(message.text);
      },
      cancelQueued: () => {
        model.push("cancel");
        return 0;
      },
    } as unknown as SessionPipeline,
    bridge,
    store,
    hearDeadlineMs: DEADLINE_MS,
    voice: {
      transcribe: () =>
        new Promise<string>((resolve, reject) =>
          hearing.push({ say: resolve, fail: () => reject(new Error("no words")) }),
        ),
      synthesize: async (text: string) => {
        await voice.ready;
        if (voice.broken && text.includes(voice.broken)) throw new Error("voice is down");
        return { base64: Buffer.from(text).toString("base64"), format: "wav" as const };
      },
    },
  });
  let n = 0;
  const wake = (score = 0.6) => {
    pi.gate = true;
    orchestrator.onWake({ score, label: "edmund" });
  };
  /** The Pi uploads what it recorded; false is its 409. */
  const upload = (id = `u${++n}`) => {
    if (!pi.gate) return false;
    pi.gate = false;
    void orchestrator.onUtterance("wav", id);
    return true;
  };
  const heard = async (index: number, words: string) => {
    hearing[index]!.say(words);
    await Bun.sleep(5);
  };
  const failed = async (index: number) => {
    hearing[index]!.fail();
    await Bun.sleep(5);
  };
  /** A question asked and taken up by the model as turn `t1`. */
  const asking = async (words = "Edmund, what is on the list?") => {
    wake();
    upload();
    await heard(hearing.length - 1, words);
    orchestrator.onTurnStarted("t1");
  };
  return {
    orchestrator,
    store,
    wake,
    upload,
    heard,
    failed,
    asking,
    enqueued,
    said,
    model,
    voice,
    pi,
  };
}

describe("a disconnect starts again from nothing", () => {
  test("drops what was waiting, and a resent recording does not run twice", async () => {
    const m = make();
    m.wake();
    m.upload("first");
    m.wake();
    m.upload("second");
    await m.heard(1, "Edmund, set a timer.");
    m.orchestrator.onScreenStatus(false);
    await m.heard(0, "Edmund, what is the weather?");
    expect(m.enqueued).toEqual([]);
    m.pi.gate = true;
    m.upload("second");
    await Bun.sleep(5);
    await m.heard(2, "Edmund, set a timer.").catch(() => {});
    expect(m.enqueued).toEqual([]);
  });

  test("so does a new connection", async () => {
    const m = make();
    m.wake();
    m.upload("first");
    (m.orchestrator as unknown as { onConnect?: () => void }).onConnect?.();
    await m.heard(0, "Edmund, what is the weather?");
    expect(m.enqueued).toEqual([]);
  });
});

describe("each recording has its own time", () => {
  test("a later one never decides that an earlier one is too old", async () => {
    const m = make();
    m.wake();
    m.upload();
    await Bun.sleep(DEADLINE_MS * 0.6);
    m.wake();
    m.upload();
    m.wake();
    m.upload();
    await m.heard(2, "Edmund, and tomorrow?");
    // The first runs out; the second is still within its own time.
    await Bun.sleep(DEADLINE_MS * 0.6);
    await m.heard(1, "Edmund, what is the weather?");
    expect(m.enqueued).toEqual(["what is the weather?", "and tomorrow?"]);
  });

  test("the newest one runs out too, and lets the held answer go on", async () => {
    const m = make();
    await m.asking();
    m.wake();
    m.upload();
    await m.orchestrator.deliver("Eggs and milk.", "t1");
    await Bun.sleep(DEADLINE_MS + 100);
    expect(m.said).toContain("Eggs and milk.");
  });
});

describe("a recording that could not be heard", () => {
  test("lets the held answer go on even when the voice fails too", async () => {
    const m = make();
    await m.asking();
    m.wake();
    m.upload();
    m.voice.broken = "catch that";
    await m.orchestrator.deliver("Eggs and milk.", "t1");
    await m.failed(1);
    await Bun.sleep(30);
    expect(m.said).toContain("Eggs and milk.");
  });
});

describe("a slow screen command", () => {
  test("does not ask the model after a later stop", async () => {
    const m = make({ layoutDelayMs: 150 });
    m.store.upsertContent({
      id: "note",
      page: "home",
      zone: "lower_third",
      component: "text_block",
      props: { text: "Soup at six" },
      lifespan: "ephemeral",
      priority: 80,
      expiresAtMs: Date.now() + 60_000,
    });
    m.wake();
    m.upload();
    await m.heard(0, "Edmund, go back.");
    m.wake();
    m.upload();
    await m.heard(1, "Edmund, stop.");
    await Bun.sleep(300);
    // Asked, if at all, before the stop, which then called it off.
    expect(m.model.at(-1)).toBe("cancel");
  });

  test("closed while it looks, it asks nothing", async () => {
    const m = make({ layoutDelayMs: 150 });
    m.store.upsertContent({
      id: "note",
      page: "home",
      zone: "lower_third",
      component: "text_block",
      props: { text: "Soup at six" },
      lifespan: "ephemeral",
      priority: 80,
      expiresAtMs: Date.now() + 60_000,
    });
    m.wake();
    m.upload();
    await m.heard(0, "Edmund, go back.");
    m.orchestrator.closeConversation("test");
    await Bun.sleep(300);
    expect(m.enqueued).toEqual([]);
  });
});

describe("an answer and a slow second wake", () => {
  test("is said once the wake turns out to be only the name", async () => {
    const m = make();
    await m.asking();
    let go!: () => void;
    m.voice.ready = new Promise<void>((resolve) => {
      go = resolve;
    });
    void m.orchestrator.deliver("Eggs and milk.", "t1");
    await Bun.sleep(5);
    m.wake();
    m.upload();
    go();
    await Bun.sleep(30);
    setSystemTime(new Date(Date.now() + 16_000));
    await Bun.sleep(60);
    await m.heard(1, "Edmund.");
    await Bun.sleep(60);
    expect(m.said).toContain("Eggs and milk.");
  });
});

describe("a reply that mentions keeping quiet", () => {
  test("is spoken, while a line that only says so is not", () => {
    const sentence = "You could ask them to keep quiet during the film.";
    expect(spokenForm(sentence)).toBe(sentence);
    expect(spokenForm("They already know.\nKEEP_QUIET")).toBe("");
    expect(spokenForm("`KEEP_DRAFT` - nothing new")).toBe("");
    expect(spokenForm("[SILENT]")).toBe("");
  });
});

describe("its own voice and the loose names", () => {
  test("only a clear name gets past 'And you'", () => {
    for (const words of ["And you said admin would do it.", "And you're with Ed now."]) {
      expect(wakeVerdict(words, 0.9, false, true)).toBe("echo");
    }
    expect(wakeVerdict("And you, Edmund, stop.", 0.9, false, true)).toBe("answer");
    expect(wakeVerdict("And you said admin would do it.", 0.9, false, false)).toBe("answer");
  });
});

describe("something that lands late", () => {
  test("an old follow-up running out does not close a newer recording", async () => {
    const m = make();
    m.wake();
    m.orchestrator.onListenTimeout({ followup: true });
    await Bun.sleep(5);
    expect(m.upload()).toBe(true);
  });

  test("speech still on its way to the screen is stopped by 'stop'", async () => {
    const m = make();
    await m.asking();
    let sent = () => {};
    m.pi.sending = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const answer = m.orchestrator.deliver("Eggs and milk.", "t1");
    await Bun.sleep(5);
    expect(m.said).toContain("Eggs and milk.");
    m.wake();
    m.upload();
    await m.heard(1, "Edmund, stop.");
    expect(m.pi.stops).toContain("user said stop");
    sent();
    await answer;
    await Bun.sleep(5);
    // It was stopped, so nothing is left playing.
    expect(
      (m.orchestrator as unknown as { pendingAudio: Map<string, unknown> }).pendingAudio.size,
    ).toBe(0);
  });
});
