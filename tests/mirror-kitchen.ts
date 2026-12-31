/**
 * A pretend kitchen for replaying how the mirror fails.
 *
 * The real integration (index.ts, the bridge, the store, the orchestrator)
 * talks over a real WebSocket to a pretend Pi. Only three things are stand-ins:
 * speech to text, text to speech and the model. Every sentence is invented.
 */
import { spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMirrorRuntime } from "../integrations/mirror/index.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import * as voice from "../integrations/mirror/src/voice.ts";
import { ownTime } from "./helpers/clock.ts";
import { until } from "./helpers/wait.ts";

type Frame = Record<string, any> & { type: string; at: number };

export type Turn = { id: string; text: string; askedAt: number; guids: string[] };

export async function openKitchen(
  timing: { heardMs?: number; voiceMs?: number; quickModel?: string } = {},
) {
  const { heardMs = 30, voiceMs = 40, quickModel = "" } = timing;
  const dir = mkdtempSync(join(tmpdir(), "mirror-kitchen-"));

  // The socket between the two is real, so the clock waits for what is on it.
  let onTheWire = 0;
  const RealWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends RealWebSocket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      this.addEventListener("message", () => onTheWire--);
    }
    override send(data: Parameters<WebSocket["send"]>[0]) {
      onTheWire++;
      super.send(data);
    }
  };
  const time = ownTime(() => onTheWire > 0);

  // Speech: a "recording" is just the words, so what was heard is what was said.
  const hear = async (data: string) => {
    await Bun.sleep(heardMs);
    return Buffer.from(data, "base64").toString("utf8");
  };
  const spies = [
    spyOn(voice, "transcribeUtterance").mockImplementation(hear),
    spyOn(voice, "warmLocalSpeech").mockImplementation(async () => {}),
    spyOn(voice, "synthesizeSpeech").mockImplementation(async (text: string) => {
      await Bun.sleep(voiceMs);
      return { base64: Buffer.from(text).toString("base64"), format: "wav" as const };
    }),
  ];
  // Only newer builds have it; the suite also runs against the live one.
  if ("transcribeLocally" in voice) {
    spies.push(spyOn(voice, "transcribeLocally" as never).mockImplementation(hear as never));
  }
  const logs: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    spies.push(
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }) as never,
    );
  }

  // The Pi: accepts everything and reports each piece of speech as played.
  const frames: Frame[] = [];
  let lose = 0;
  let socket: { send(data: string): void; close(): void } | null = null;
  let connections = 0;
  const toMac = (frame: Record<string, unknown>) => {
    if (!socket) return;
    onTheWire++;
    socket.send(JSON.stringify({ v: 2, ...frame }));
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const headers = { "Sec-WebSocket-Protocol": "constellation-mirror-v2" };
      if (bunServer.upgrade(request, { headers })) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        socket = ws;
        onTheWire = 0;
        connections += 1;
        toMac({ type: "hello", node: "pi", revision: 0, protocol: 2 });
      },
      message(_ws, raw) {
        onTheWire--;
        const frame = { ...JSON.parse(String(raw)), at: Date.now() } as Frame;
        frames.push(frame);
        toMac({ type: "ack", replyTo: frame.id, status: "accepted" });
        if (frame.type === "audio_play" && lose > 0) lose -= 1;
        else if (frame.type === "audio_play") {
          setTimeout(() => toMac({ type: "audio_done", replyTo: frame.id, status: "ok" }), 60);
        }
      },
    },
  });

  // The model: each request waits for the test to answer it.
  const turns: Turn[] = [];
  const waiting: Array<{ text: string; msgGuid: string }> = [];
  const added: string[] = [];
  let busy = false;
  let count = 0;
  const startNext = () => {
    if (busy || waiting.length === 0) return;
    busy = true;
    const batch = waiting.splice(0);
    turns.push({
      id: `turn:${++count}`,
      text: batch.map((m) => m.text).join("\n"),
      askedAt: Date.now(),
      guids: batch.map((m) => m.msgGuid),
    });
  };
  const interrupted: string[] = [];
  let life: any;
  let deliver: (text: string, turnId?: string) => Promise<unknown>;
  const runtime = await startMirrorRuntime({
    config: {
      paths: { data_dir: dir },
      owner: { name: "Pat Example" },
      contacts: [],
      keys: { openrouter: "" },
      memory_recall: { provider: "off" },
      kitchen: { dir: join(dir, "kitchen") },
      alerts: { operator_handle: "" },
      mirror: {
        enabled: true,
        host: "127.0.0.1",
        port: server.port,
        token: "kitchen-test-token",
        reconnect_ms: 100,
        ack_timeout_ms: 1_000,
        session_key: "mirror:pi-4",
        followup_window: true,
        default_ttl_seconds: 300,
        kokoro_enabled: false,
        quick_model: quickModel,
        quick_openrouter_model: "",
      },
    },
    channel: {
      pipeline: {
        enqueue(_key: unknown, message: { text: string; msgGuid: string }) {
          waiting.push(message);
          startNext();
        },
        cancelQueued: () => waiting.splice(0).length,
      },
      interruptTurn: (_key: unknown, reason: string) => {
        interrupted.push(reason);
        busy = false;
        queueMicrotask(startNext);
        return true;
      },
      prepareTurn: () => {},
      addToTurn: async (_key: unknown, text: string) => {
        if (!busy) return false;
        added.push(text);
        return true;
      },
      setLifecycle: (hooks: unknown) => {
        life = hooks;
      },
      setDeliverer: (fn: typeof deliver) => {
        deliver = fn;
      },
    },
  } as never);

  // A second handle on the store is how the model's own tools reach the mirror.
  const tools = new MirrorStore(dir);
  await until(() => frames.some((frame) => frame.type === "snapshot"));
  await Bun.sleep(30);

  let n = 0;
  const id = (kind: string) => `${kind}:kitchen:${++n}`;
  const words = (text: string) => Buffer.from(text).toString("base64");

  /** Everything said aloud. */
  const said = () =>
    frames
      .filter((f) => f.type === "audio_play")
      .map((f) => Buffer.from(f.data, "base64").toString("utf8"));

  /**
   * Words the glass showed from the mirror's side since `from`: a line in the
   * conversation or on the waiting card. A spinner or a bare "listening" is not
   * a sign of anything.
   */
  const signs = (from = 0): string[] =>
    frames.slice(from).flatMap((f) => {
      if (f.type !== "overlay_set" || f.overlay.phase === "idle") return [];
      const lines = (f.overlay.messages ?? [])
        .filter((m: { role: string }) => m.role !== "user")
        .map((m: { text: string }) => m.text);
      return [...lines, f.overlay.botText, f.overlay.detail].filter(Boolean) as string[];
    });

  return {
    frames,
    turns,
    added,
    /** Everything that has reached the model, as its own request or joined to one. */
    reached: () => [...turns.map((turn) => turn.text), ...added].join(" | "),
    logs,
    interrupted,
    said,
    signs,
    mark: () => frames.length,
    /** The Pi never says the next pieces of speech finished playing. */
    losePlaybackReports(count = 1) {
      lose = count;
    },
    /** The name, then a sentence: what a first try sends. */
    async call(text: string, score = 0.86) {
      toMac({ type: "wake", id: id("wake"), score, label: "edmund" });
      await Bun.sleep(10);
      toMac({ type: "utterance", id: id("utterance"), format: "wav", data: words(text) });
    },
    /** A sentence with no wake word, in the window after an answer. */
    followup(text: string) {
      toMac({ type: "utterance", id: id("utterance"), format: "wav", data: words(text) });
    },
    /** Woken, then nothing was recorded. */
    async callThenSilence(score: number) {
      toMac({ type: "wake", id: id("wake"), score, label: "edmund" });
      await Bun.sleep(30);
      toMac({ type: "wake_timeout", id: id("timeout") });
    },
    /** Something the Pi might send that this build may not know yet. */
    piSends: (frame: Record<string, unknown>) => toMac({ id: id("pi"), ...frame }),
    async asked(count = 1): Promise<Turn> {
      if (!(await until(() => turns.length >= count))) {
        throw new Error(`the model was never asked request ${count}`);
      }
      return turns[count - 1]!;
    },
    model: {
      start: (turn: Turn) => life.onStarted(turn.id, turn.guids),
      tool: (turn: Turn, name: string) => life.onActivity(turn.id, "working", name),
      writes: (turn: Turn, delta: string) => life.onTextDelta(turn.id, delta),
      async answers(turn: Turn, reply: string) {
        await deliver(reply, turn.id);
        await life.onSettled(turn.id, reply === "[SILENT]" ? "silent" : "delivered");
        busy = false;
        startNext();
      },
      /** Something the full session says on its own: a brief, a reminder. */
      brief: (text: string) => deliver(text, "turn:unrelated"),
      /** speak_on_mirror, exactly as the tool does it. */
      speakTool: (text: string) => tools.enqueueLocalSpeak(text),
      /** Close(), exactly as the tool does it. */
      closeTool: () => tools.enqueueLocalClose(),
    },
    /** The network drops and comes back. */
    async dropConnection() {
      const before = connections;
      socket?.close();
      socket = null;
      onTheWire = 0;
      await until(() => connections > before);
      await until(() => frames.some((f) => f.type === "snapshot" && f.at > Date.now() - 500));
    },
    async close() {
      await runtime?.stop();
      tools.close();
      server.stop(true);
      time.stop();
      globalThis.WebSocket = RealWebSocket;
      for (const spy of spies.reverse()) spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type Kitchen = Awaited<ReturnType<typeof openKitchen>>;
