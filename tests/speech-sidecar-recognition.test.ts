/**
 * The recognition half of speech-sidecar.py, run for real with stand-in
 * models: which recognizer loads, how it is bounded, and that a recording
 * does not wait behind a sentence being spoken.
 */

import { afterAll, describe, expect, spyOn, test } from "bun:test";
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
import { join, resolve } from "node:path";
import {
  conversationIntent,
  opensWithName,
  stripInvocation,
} from "../integrations/mirror/src/utterance.ts";
import { SpeechSidecar, defaultPython } from "../src/voice/speech-sidecar.ts";

const dir = mkdtempSync(join(tmpdir(), "sidecar-recognition-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SCRIPT = resolve(import.meta.dir, "../src/voice/speech-sidecar.py");
const python = defaultPython();

const stubs: Record<string, string> = {
  "misaki/__init__.py": "raise ImportError('not in this test')\n",
  "kokoro_onnx/__init__.py": `import os, time
if os.environ.get("IMPORT_MARKER"):
    open(os.environ["IMPORT_MARKER"], "w").close()
class Kokoro:
    def __init__(self, *a): pass
    def create(self, text, **kw):
        if text != "Ready.":
            open(__file__ + ".speaking", "w").close()
            time.sleep(1.5)
        return [0.0] * 10, 24000
`,
  "faster_whisper/__init__.py": `import json
class Segment:
    def __init__(self, text): self.text = text
class WhisperModel:
    def __init__(self, size, **kw): self.size = size
    def transcribe(self, audio, **kw):
        return [Segment(json.dumps({"size": self.size, **kw}))], None
`,
  "faster_whisper/audio.py":
    "def decode_audio(handle, sampling_rate): return [0.0] * sampling_rate\n",
  "huggingface_hub/__init__.py": `import os
def try_to_load_from_cache(repo, name): return os.environ.get("FAKE_WEIGHTS") or None
`,
  "mlx/__init__.py": "",
  "mlx/core.py": "def array(a): return a\ndef set_cache_limit(n): pass\ndef clear_cache(): pass\n",
  "parakeet_mlx/__init__.py": `class Result:
    text = " heard by parakeet "
class Model:
    preprocessor_config = None
    def generate(self, mel): return [Result()]
def from_pretrained(path): return Model()
`,
  "parakeet_mlx/audio.py": "def get_logmel(a, config): return a\n",
};
for (const [name, body] of Object.entries(stubs)) {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), body);
}
const weights = join(dir, "model.safetensors");
writeFileSync(weights, "");

type Reply = {
  id: string;
  g2p?: string;
  ok?: boolean;
  text?: string;
  stt?: string;
  audio_ms?: number;
};

async function engine(model: string, extra: Record<string, string> = {}) {
  const proc = Bun.spawn([python, SCRIPT], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: {
      ...process.env,
      PYTHONPATH: dir,
      PYTHONDONTWRITEBYTECODE: "1",
      KOKORO_MODEL: weights,
      KOKORO_VOICES: weights,
      WHISPER_MODEL: model,
      KOKORO_LAZY: "0",
      ...extra,
    },
  });
  const reader = proc.stdout.getReader();
  let buffer = "";
  const next = async (): Promise<Reply> => {
    while (!buffer.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("engine exited");
      buffer += new TextDecoder().decode(value);
    }
    const end = buffer.indexOf("\n");
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    return JSON.parse(line) as Reply;
  };
  const send = (request: object) => {
    proc.stdin.write(`${JSON.stringify(request)}\n`);
    proc.stdin.flush();
  };
  const boot = await next();
  const stop = async () => {
    proc.stdin.end();
    await proc.exited;
  };
  return { boot, next, send, stop, proc };
}

const wav = Buffer.from("x".repeat(64)).toString("base64");

describe.skipIf(!existsSync(python))("speech-sidecar.py recognition", () => {
  test("hearing alone loads no Kokoro until the first fallback and keeps transcribing", async () => {
    const marker = join(dir, "lazy-imported");
    const e = await engine("parakeet", {
      KOKORO_LAZY: "1",
      IMPORT_MARKER: marker,
      FAKE_WEIGHTS: weights,
    });
    try {
      expect(e.boot).toMatchObject({ ok: true, g2p: "deferred", stt: "parakeet" });
      // A real 16 kHz mono WAV should bypass the stand-in decoder, which
      // always returns one second regardless of the input.
      const clip = readFileSync(join(import.meta.dir, "fixtures/turn-detector/finished.wav"));
      e.send({ id: "hear", stt: true, wav: clip.toString("base64") });
      expect(await e.next()).toMatchObject({
        text: "heard by parakeet",
        audio_ms: Math.floor(clip.readUInt32LE(clip.indexOf("data") + 4) / 32),
      });
      expect(existsSync(marker)).toBe(false);
      e.send({ id: "fallback", text: "Ready." });
      expect(await e.next()).toMatchObject({ id: "fallback", ok: true });
      expect(existsSync(marker)).toBe(true);
      e.send({ id: "again", stt: true, wav });
      expect((await e.next()).text).toBe("heard by parakeet");
    } finally {
      await e.stop();
    }
  }, 30_000);

  test("a missing fallback graph does not disable local hearing", async () => {
    const e = await engine("base.en", { KOKORO_LAZY: "1", KOKORO_MODEL: "" });
    try {
      expect(e.boot).toMatchObject({ ok: true, stt: "whisper-base.en" });
      e.send({ id: "say", text: "Ready." });
      expect(await e.next()).toMatchObject({ id: "say", ok: false });
      e.send({ id: "hear", stt: true, wav });
      expect(await e.next()).toMatchObject({ id: "hear", ok: true });
    } finally {
      await e.stop();
    }
  }, 30_000);

  test("a recording is answered while a sentence is still being spoken", async () => {
    const e = await engine("base.en");
    e.send({ id: "say", text: "A long sentence.", voice: "af_heart" });
    const speaking = join(dir, "kokoro_onnx/__init__.py.speaking");
    while (!existsSync(speaking)) await Bun.sleep(10);
    e.send({ id: "hear", stt: true, wav });
    expect(await e.next()).toMatchObject({ id: "hear", ok: true });
    expect(await e.next()).toMatchObject({ id: "say", ok: true });
    await e.stop();
    expect(e.proc.exitCode).toBe(0);
  }, 30_000);

  test("Whisper's retries and length are bounded", async () => {
    const e = await engine("base.en");
    e.send({ id: "hear", stt: true, wav, prompt: "" });
    const reply = await e.next();
    const asked = JSON.parse(reply.text ?? "{}") as Record<string, unknown>;
    expect(asked).toMatchObject({
      size: "base.en",
      temperature: [0, 0.4],
      best_of: 1,
      max_new_tokens: 128,
      initial_prompt: null,
    });
    expect(asked).not.toHaveProperty("no_repeat_ngram_size");
    expect(reply.audio_ms).toBe(1000);
    await e.stop();
  }, 30_000);

  test("Parakeet is used when its weights are on this machine", async () => {
    const e = await engine("parakeet", { FAKE_WEIGHTS: weights });
    expect(e.boot.stt).toBe("parakeet");
    e.send({ id: "hear", stt: true, wav });
    expect((await e.next()).text).toBe("heard by parakeet");
    await e.stop();
  }, 30_000);

  test("Parakeet that is not downloaded falls back to Whisper, without fetching it", async () => {
    const e = await engine("parakeet", { FAKE_WEIGHTS: "" });
    expect(e.boot.stt).toBe("whisper-base.en");
    await e.stop();
  }, 30_000);

  test("no recognizer is loaded when recognition is off", async () => {
    const marker = join(dir, "eager-imported");
    const e = await engine("", { IMPORT_MARKER: marker });
    expect(e.boot.stt).toBe("off");
    expect(existsSync(marker)).toBe(true);
    e.send({ id: "hear", stt: true, wav });
    expect((await e.next()).ok).toBe(false);
    await e.stop();
  }, 30_000);
});

describe("local recognition log", () => {
  test("says how long it took, and none of the words", async () => {
    const fake = join(dir, "python3");
    writeFileSync(
      fake,
      `#!/bin/sh\necho '{"id":"boot","ok":true,"ready":true,"g2p":"misaki","stt":"parakeet"}'\nread -r line\necho '{"id":"s1","ok":true,"text":"private words","ms":190,"queued_ms":4,"audio_ms":3100}'\nread -r line\n`,
    );
    chmodSync(fake, 0o755);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    const sidecar = new SpeechSidecar({
      engine: "phonon",
      python: fake,
      voice: "x",
      sttModel: "parakeet",
      tag: "test",
    });
    try {
      expect(await sidecar.transcribe("AAAA")).toBe("private words");
    } finally {
      sidecar.stop();
      log.mockRestore();
    }
    const line = lines.find((l) => l.includes("local stt"));
    expect(line).toMatch(/local stt \d+ms \(recognizer 190ms, queued 4ms, audio 3\.1s\)/);
    expect(lines.join("\n")).not.toContain("private words");
    expect(lines.join("\n")).toContain("stt=parakeet");
  });
});

describe("the name as Parakeet spells it", () => {
  test("is taken off the front of the request whole", () => {
    expect(stripInvocation("Hey Edmonds, play some music")).toBe("play some music");
    expect(stripInvocation("Hey Edmont, play some music")).toBe("play some music");
    expect(conversationIntent(stripInvocation("Hey Edmonds, stop"))).toBe("stop");
    expect(conversationIntent("Stop, Edmonds.")).toBe("stop");
    expect(stripInvocation("Edmonton weather tomorrow")).toBe("Edmonton weather tomorrow");
  });

  test("still opens an unsure wake, and a lettered greeting is taken off", () => {
    expect(opensWithName("Hey Edmunds, what time is it?")).toBe(true);
    expect(stripInvocation("K. Edmonds turned the lights off.")).toBe("turned the lights off.");
    expect(opensWithName("Edmund's keys are on the table")).toBe(false);
  });

  test("a quantity with thanks is an answer, not a goodbye", () => {
    expect(conversationIntent("One, thanks.")).toBe("message");
    expect(conversationIntent("One day, thanks.")).toBe("message");
    expect(conversationIntent("Thanks, have a good one.")).toBe("bye");
  });
});
