import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { SpeechSidecar } from "../integrations/mirror/src/speech.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import {
  stopLocalTts,
  transcribeLocally,
  transcribeUtterance,
} from "../integrations/mirror/src/voice.ts";
import type { Config } from "../src/config/config.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const done of cleanup.splice(0).reverse()) done();
});

const wav = Buffer.alloc(100).toString("base64");

describe("what the recognizer is told", () => {
  function recognizer(heard: string | null) {
    const prompts: Array<string | undefined> = [];
    const hosted: string[] = [];
    const installed = spyOn(SpeechSidecar.prototype, "installed").mockReturnValue(true);
    const transcribe = spyOn(SpeechSidecar.prototype, "transcribe").mockImplementation(
      async (_wav: string, prompt?: string) => {
        prompts.push(prompt);
        return heard;
      },
    );
    const network = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      hosted.push(String((init.body as FormData).get("prompt")));
      return Response.json({ text: "from away" });
    }) as unknown as typeof fetch);
    cleanup.push(() => {
      stopLocalTts();
      installed.mockRestore();
      transcribe.mockRestore();
      network.mockRestore();
    });
    const config = {
      mirror: { kokoro_enabled: true },
      owner: { name: "Zorblat Vane" },
      contacts: [{ name: "Quimby Ash", handles: ["x"] }],
      keys: { openrouter: "test" },
    } as unknown as Config;
    return { prompts, hosted, config };
  }

  test("local silence ends a confirmed turn without sending any audio away", async () => {
    const r = recognizer("");
    expect(await transcribeUtterance(wav, r.config)).toBe("");
    expect(r.prompts[0]).toContain("Zorblat, Quimby");
    expect(r.hosted).toEqual([]);
  });

  test("a local answer stays local too", async () => {
    const r = recognizer("words");
    expect(await transcribeUtterance(wav, r.config)).toBe("words");
    expect(r.hosted).toEqual([]);
  });

  test("a failed recognizer logs the hosted fallback without sharing household names", async () => {
    const r = recognizer(null);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    cleanup.push(() => warning.mockRestore());
    expect(await transcribeUtterance(wav, r.config)).toBe("from away");
    expect(warning).toHaveBeenCalledWith(
      "[mirror] local stt unavailable — using hosted transcription",
    );
    expect(r.prompts[0]).toContain("Zorblat, Quimby");
    expect(r.hosted).toHaveLength(1);
    expect(r.hosted[0]).not.toContain("Zorblat");
  });

  test("disabled local hearing logs the same fallback on a confirmed wake", async () => {
    const r = recognizer("");
    r.config.mirror = { ...r.config.mirror, kokoro_enabled: false };
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    cleanup.push(() => warning.mockRestore());
    expect(await transcribeUtterance(wav, r.config)).toBe("from away");
    expect(r.prompts).toEqual([]);
    expect(r.hosted).toHaveLength(1);
    expect(warning).toHaveBeenCalledWith(
      "[mirror] local stt unavailable — using hosted transcription",
    );
  });

  test("an unsure recording gets no hint and never leaves", async () => {
    const r = recognizer("");
    expect(await transcribeLocally(wav, r.config)).toBe("");
    expect(r.prompts).toEqual([""]);
    expect(r.hosted).toEqual([]);
  });

  test("without local speech an unsure recording is not transcribed at all", async () => {
    const r = recognizer("words");
    r.config.mirror = { ...r.config.mirror, kokoro_enabled: false };
    expect(await transcribeLocally(wav, r.config)).toBeNull();
    expect(r.prompts).toEqual([]);
    expect(r.hosted).toEqual([]);
  });
});

describe("the bridge", () => {
  async function connect(unsureWakes: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "edmund-mirror-answers-"));
    const frames: Array<Record<string, unknown>> = [];
    const received: unknown[] = [];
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
          socket.send(
            JSON.stringify({ v: 2, type: "hello", node: "pi", revision: 0, protocol: 2 }),
          );
        },
        message(socket, raw) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          frames.push(frame);
          socket.send(JSON.stringify({ v: 2, type: "ack", replyTo: frame.id, status: "accepted" }));
        },
      },
    });
    const bridge = new MirrorBridge(
      {
        mirror: {
          host: "127.0.0.1",
          port: server.port,
          token: "bridge-test-household-token",
          reconnect_ms: 1_000,
          ack_timeout_ms: 1_000,
          unsure_wakes: unsureWakes,
        },
      } as unknown as Config,
      new MirrorStore(dir),
      {
        onUtterance: (_data, _id, capture) => {
          received.push(capture);
        },
      },
    );
    bridge.start();
    cleanup.push(() => {
      bridge.stop();
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i += 1) await Bun.sleep(10);
    };
    await until(() => frames.some((frame) => frame.type === "snapshot"));
    return { frames, received, until, screen: () => screen! };
  }

  test("says it takes unsure wakes only when the setting is on", async () => {
    const off = await connect(false);
    expect(off.frames.find((frame) => frame.type === "snapshot")?.features).toEqual(["interrupt"]);
    const on = await connect(true);
    expect(on.frames.find((frame) => frame.type === "snapshot")?.features).toEqual([
      "interrupt",
      "unsure",
    ]);
  });

  test("answers a recording at once and passes on what the screen reported", async () => {
    const link = await connect(false);
    link.frames.length = 0;
    link.screen().send(
      JSON.stringify({
        v: 2,
        id: "utterance:1",
        type: "utterance",
        format: "wav",
        data: wav,
        closed: "silence",
        quietMs: 600,
        atMs: 5,
      }),
    );
    await link.until(() => link.received.length > 0);
    expect(link.frames.map((frame) => frame.type)).toContain("ping");
    expect(link.received[0]).toMatchObject({ closed: "silence", quietMs: 600, atMs: 5 });
  });
});
