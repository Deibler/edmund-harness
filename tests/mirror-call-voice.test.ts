import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Acknowledgements } from "../integrations/mirror/src/acknowledge.ts";
import { StreamedReply } from "../integrations/mirror/src/streamed-reply.ts";
import { mirrorVoice, stopLocalTts, warmLocalSpeech } from "../integrations/mirror/src/voice.ts";
import type { Config } from "../src/config/config.ts";
import { type SidecarFactory, phononPool } from "../src/voice/shared-phonon.ts";
import { SpeechSidecar } from "../src/voice/speech-sidecar.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const dir = mkdtempSync(join(tmpdir(), "mirror-voice-"));
mkdirSync(join(dir, "calls"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const config = (mirror: Record<string, unknown> = {}, calls = true, dataDir = dir) =>
  ({
    paths: { data_dir: dataDir },
    facetime: { enabled: calls, kokoro_voice: "" },
    voice_lab: { enabled: false },
    integrationSections: {},
    mirror: { kokoro_voice: "af_heart", ...mirror },
  }) as unknown as Config;

const tune = (voice: string, speed = 1) =>
  writeFileSync(join(dir, "calls", "voice.json"), JSON.stringify({ voice, speed }));

describe("the mirror's voice", () => {
  test("follows the call voice, and follows it again when it changes", () => {
    const same = config();
    tune("phonon:Micah");
    expect(mirrorVoice(same)).toEqual({ voice: "phonon:Micah", speed: 1 });
    tune("bm_daniel", 1.2);
    expect(mirrorVoice(same)).toEqual({ voice: "bm_daniel", speed: 1.2 });
  });

  test("[mirror].voice overrides it; a bad one is ignored", () => {
    tune("phonon:Micah");
    expect(mirrorVoice(config({ voice: "bm_george" })).voice).toBe("bm_george");
    expect(mirrorVoice(config({ voice: "../x" })).voice).toBe("phonon:Micah");
  });

  test("with no tuned voice: the call default when calls are on, else kokoro_voice", () => {
    const empty = join(dir, "nothing");
    expect(mirrorVoice(config({}, true, empty)).voice).toBe("bm_daniel");
    expect(mirrorVoice(config({}, false, empty)).voice).toBe("af_heart");
  });

  test("a wake defers Kokoro only while the mirror follows Phonon", async () => {
    const lazy: boolean[] = [];
    const installed = spyOn(SpeechSidecar.prototype, "installed").mockReturnValue(true);
    const warm = spyOn(SpeechSidecar.prototype, "warmup").mockImplementation(async function (
      this: SpeechSidecar,
    ) {
      lazy.push(this.deferKokoro());
    });
    try {
      const same = config({ kokoro_enabled: true, local_stt_model: "parakeet" });
      tune("phonon:Micah");
      await warmLocalSpeech(same);
      expect(lazy.splice(0)).toEqual([true, false]); // hearing, then shared Phonon
      tune("bm_daniel");
      await warmLocalSpeech(same);
      expect(lazy.splice(0)).toEqual([false]);
      stopLocalTts();
      tune("phonon:Micah");
      await warmLocalSpeech(config({ kokoro_enabled: true, local_stt_model: "" }));
      expect(lazy).toEqual([false]); // only Phonon
    } finally {
      stopLocalTts();
      installed.mockRestore();
      warm.mockRestore();
    }
  });

  test("a waiting line is made again after the voice changes", async () => {
    const made: string[] = [];
    let voice = "a";
    const acks = new Acknowledgements(
      async (text) => made.push(`${voice}:${text}`),
      () => voice,
    );
    await acks.next(false).audio;
    await acks.next(false).audio;
    await acks.next(false).audio;
    await acks.next(false).audio;
    expect(made).toHaveLength(3);
    voice = "b";
    await acks.next(false).audio;
    expect(made[3]).toStartWith("b:");
  });
});

describe("the shared Phonon process", () => {
  function rig() {
    const order: string[] = [];
    const gates: (() => void)[] = [];
    let spawned = 0;
    let stopped = 0;
    let resident: () => boolean = () => false;
    const create: SidecarFactory = (_voice, wants) => {
      spawned += 1;
      resident = wants;
      return {
        synthesize: async (text) => {
          order.push(text);
          await new Promise<void>((go) => gates.push(go));
          return { pcm: new Uint8Array(2), sampleRate: 24_000, synthesisMs: 1 };
        },
        warmup: async () => {},
        voices: async () => [],
        stop: () => {
          stopped += 1;
        },
      };
    };
    const finish = async () => {
      gates.shift()?.();
      await Bun.sleep(0);
    };
    return {
      pool: phononPool(create),
      order,
      finish,
      counts: () => ({ spawned, stopped, resident: resident() }),
    };
  }

  test("one process, one line at a time, a call ahead of waiting mirror lines", async () => {
    const { pool, order, finish, counts } = rig();
    const mirror = pool("mirror", { voice: "Micah" });
    const call = pool("call", { voice: "Micah", resident: () => true });
    const all = Promise.all([
      mirror.synthesize("m1", "Micah"),
      mirror.synthesize("m2", "Micah"),
      call.synthesize("c1", "Micah"),
    ]);
    await Bun.sleep(0);
    expect(order).toEqual(["m1"]);
    await finish();
    await finish();
    await finish();
    await all;
    expect(order).toEqual(["m1", "c1", "m2"]);
    expect(counts()).toEqual({ spawned: 1, stopped: 0, resident: true });
  });

  test("stops only when nothing holds it, and stops counting a holder who left", async () => {
    const { pool, counts } = rig();
    const mirror = pool("mirror", { voice: "Micah" });
    const call = pool("call", { voice: "Micah", resident: () => true });
    await mirror.warmup();
    call.stop();
    expect(counts()).toEqual({ spawned: 1, stopped: 0, resident: false });
    expect(await call.synthesize("late", "Micah")).toBeNull();
    mirror.stop();
    mirror.stop();
    expect(counts().stopped).toBe(1);
  });
});

describe("speaking sentence by sentence", () => {
  function reply(eager: boolean) {
    const said: string[] = [];
    const out = new StreamedReply("t1", "m1", {
      eager,
      gate: () => "go",
      playing: () => false,
      allowed: () => true,
      say: async (_reply, chunk) => {
        said.push(chunk.text);
        return "done";
      },
      queued: () => {},
      drained: () => {},
    });
    return { out, said };
  }

  test("eager says a sentence as soon as the next one starts", async () => {
    const { out, said } = reply(true);
    out.push("It's twenty-four degrees. To");
    await out.settled();
    expect(said).toEqual(["It's twenty-four degrees."]);
    out.push("night drops to eighteen.");
    out.finish("It's twenty-four degrees. Tonight drops to eighteen.");
    await out.settled();
    expect(said).toEqual(["It's twenty-four degrees.", "Tonight drops to eighteen."]);
  });

  test("not eager, a short answer waits for its end", async () => {
    const { out, said } = reply(false);
    out.push("It's twenty-four degrees. Tonight");
    await out.settled();
    expect(said).toEqual([]);
  });

  test("eager keeps what came before a tool call, and does not say it twice", async () => {
    const { out, said } = reply(true);
    out.push("Let me ask Edmund.");
    out.toolStarted();
    await out.settled();
    expect(said).toEqual(["Let me ask Edmund."]);
    out.push("It's on the way.");
    out.finish("It's on the way.");
    await out.settled();
    expect(said).toEqual(["Let me ask Edmund.", "It's on the way."]);
  });
});
