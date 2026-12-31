/**
 * The turn detector end to end: the real sidecar and Smart Turn model, over
 * its JSON protocol, on speech rendered once by macOS `say` and kept in
 * tests/fixtures/turn-detector/. It rendered them at each run until
 * 2026-12-05, and a render made while another `say` runs is not the same
 * audio: of eight made at once, one scored 0.44 where the usual one scores
 * 0.73, and the test failed when other tests ran beside it. Skipped where
 * the Kokoro venv or the model is absent (CI).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultPython } from "../src/voice/speech-sidecar.ts";
import { TurnDetector } from "../src/voice/turn-detector.ts";

const model = resolve(import.meta.dir, "../native/facetime/build/smart-turn-v3.2-cpu.onnx");
const installed = existsSync(defaultPython()) && existsSync(model);

/** A fixture's 16 kHz mono 16-bit PCM, as base64. */
function speech(name: "finished" | "trailing"): string {
  const wav = readFileSync(join(import.meta.dir, "fixtures", "turn-detector", `${name}.wav`));
  const data = wav.indexOf("data");
  const length = wav.readUInt32LE(data + 4);
  return wav.subarray(data + 8, data + 8 + length).toString("base64");
}

describe.skipIf(!installed)("TurnDetector", () => {
  test("a finished sentence scores as a turn end; one that trails off does not", async () => {
    const detector = new TurnDetector({ python: defaultPython(), model, timeoutMs: 5_000 });
    detector.start();
    // "Okay, I'll meet you at the coffee shop at five."
    const finished = speech("finished");
    // "So I was thinking that maybe we could, um, and then"
    const trailing = speech("trailing");
    let done = null;
    for (let i = 0; i < 50 && !done; i++) {
      done = await detector.verdict(finished);
      if (!done) await new Promise((r) => setTimeout(r, 200));
    }
    const open = await detector.verdict(trailing);
    detector.stop();
    expect(done?.probability).toBeGreaterThan(0.5);
    expect(open?.probability).toBeLessThan(0.5);
    // It is asked in the middle of a call, so a verdict that takes seconds is no use.
    expect(done!.ms).toBeLessThan(1_000);
  });

  test("unusable input is no verdict, never a throw", async () => {
    const detector = new TurnDetector({ python: defaultPython(), model, timeoutMs: 5_000 });
    expect(await detector.verdict("")).toBeNull();
    detector.stop();
  });
});
