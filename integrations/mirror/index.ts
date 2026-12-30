/**
 * Smart-mirror integration — public surface.
 *
 * The mirror is a *channel*, not just a tool surface: the user speaks to it,
 * replies are spoken back and drawn on glass, and its sessions flow through
 * the same pipeline iMessage uses. That is why this package receives the
 * host's `channel` capabilities (pipeline, interrupt, lifecycle, deliverer)
 * while ordinary tool integrations do not.
 *
 * The split inside this package matters:
 *   - `src/context.ts`, `src/store.ts`, `src/assets.ts`, `src/protocol.ts`
 *     are the LIGHT surface the core pipeline imports directly (session
 *     detection, envelope block, widget mutations from MCP tools).
 *   - `src/bridge.ts`, `src/orchestrator.ts`, `src/voice.ts`, `src/speech.ts`
 *     are the HEAVY runtime — a WebSocket to the Pi, a Python speech sidecar,
 *     model lifecycle state. Those are imported dynamically below, so a daemon
 *     with the mirror disabled never loads them.
 */

import type { Config } from "../../src/config/config.ts";
import type { IntegrationRuntime, IntegrationRuntimeContext } from "../../src/integrations/host.ts";
import type { SessionKey } from "../../src/sessions/key.ts";
import { log } from "../../src/util/log.ts";
import { mirrorConfig } from "./config.ts";

// Light surface re-exports — what core and the MCP tools consume.
export { mirrorEnvelopeBlock } from "./src/context.ts";
export { MirrorStore } from "./src/store.ts";
export { publishMirrorAsset, mirrorComponentForAsset } from "./src/assets.ts";
export { mirrorFrameId } from "./src/protocol.ts";
export type { MirrorDelivery } from "./src/bridge.ts";

/**
 * Start the mirror channel: connect to the Pi's bridge, wire the voice
 * orchestrator into the turn pipeline, and register the mirror as a delivery
 * medium so every reply addressed to a `mirror:*` session is spoken and drawn.
 *
 * Returns null when the mirror is disabled or unconfigured — a host with no
 * glass attached simply has no mirror channel.
 */
export async function startMirrorRuntime(
  ctx: IntegrationRuntimeContext,
): Promise<IntegrationRuntime | null> {
  const config = ctx.config as Config;
  if (!mirrorConfig(config)?.enabled || !mirrorConfig(config).host) return null;
  if (!ctx.channel) {
    // The mirror cannot function as a tool-only plugin; failing loudly here
    // beats silently starting a bridge whose turns can never reach the model.
    log.error("mirror", "channel capabilities not granted — refusing to start");
    return null;
  }

  const { MirrorStore } = await import("./src/store.ts");
  const { MirrorBridge } = await import("./src/bridge.ts");
  const { MirrorOrchestrator } = await import("./src/orchestrator.ts");
  const { MirrorBackgroundWatch } = await import("./src/background-watch.ts");

  const store = new MirrorStore(config.paths.data_dir);

  // Two-phase init: the orchestrator needs the bridge to speak, the bridge
  // needs the orchestrator's handlers. Wire via a late-bound reference.
  let orchestrator: InstanceType<typeof MirrorOrchestrator> | null = null;
  // Start the model while the person is still talking. No model call.
  const prepareModel = () =>
    ctx.channel!.prepareTurn?.(
      mirrorConfig(config).session_key as SessionKey,
      mirrorConfig(config).quick_model
        ? "mirror-voice"
        : config.alerts.operator_handle || "mirror-voice",
    );
  const bridge = new MirrorBridge(config, store, {
    onWake: (detection) => {
      // Start loading the speech models while the person is still talking;
      // they unload again after a quiet spell. Not awaited: the turn already
      // copes with the sidecar not being ready yet.
      void import("./src/voice.ts").then(({ warmLocalSpeech }) =>
        warmLocalSpeech(config).catch(() => {}),
      );
      prepareModel();
      orchestrator?.onWake(detection);
    },
    onUtterance: (wav, eventId, capture) => void orchestrator?.onUtterance(wav, eventId, capture),
    onAudioDone: (err, requestId, detail, playback) =>
      orchestrator?.onAudioDone(err, requestId, detail, playback),
    onListenTimeout: (capture) => orchestrator?.onListenTimeout(capture),
    onSpeakText: (text, requestId, askedAtMs) => {
      if (orchestrator?.calledOffSince(askedAtMs)) {
        return Promise.resolve({ delivered: false, suppressed: true });
      }
      return (
        orchestrator?.speak(text, "tool", requestId) ??
        Promise.resolve({ delivered: false, error: "mirror orchestrator unavailable" })
      );
    },
    onCloseConversation: (requestId) => orchestrator?.closeConversation(`model tool ${requestId}`),
    onConnect: () => orchestrator?.onConnect(),
    onMic: (present, detail) => orchestrator?.onMic(present, detail),
    onScreenStatus: (connected) => {
      orchestrator?.onScreenStatus(connected);
      if (connected) prepareModel();
      log.info("mirror", `screen ${connected ? "connected" : "disconnected"}`);
    },
  });

  const sessionKey = mirrorConfig(config).session_key as SessionKey;
  orchestrator = new MirrorOrchestrator({
    config,
    // The pipeline is passed through the channel capability bundle; its
    // concrete type lives in core, so it is opaque to the host API.
    pipeline: ctx.channel.pipeline as never,
    bridge,
    store,
    interruptModel: (reason: string) => ctx.channel!.interruptTurn(sessionKey, reason),
    addToTurn: (words: string) =>
      ctx.channel!.addToTurn?.(sessionKey, words) ?? Promise.resolve(false),
  });
  orchestrator.prepare();

  const quick = mirrorConfig(config).quick_model
    ? await startQuick(config, store, orchestrator, ctx.channel.pipeline as never, () =>
        bridge.flush(),
      )
    : null;

  // Live projection of the authoritative model/turn lifecycle onto the glass.
  // With the quick voice on, the full session works behind it: its turns are
  // not the conversation, only their results are.
  ctx.channel.setLifecycle(
    quick
      ? {
          onStarted: (turnId: string, guids: string[] = []) =>
            quick.started(
              turnId,
              guids.filter((g) => g.startsWith(HANDOVER)).map((g) => g.slice(HANDOVER.length)),
            ),
          onActivity: () => {},
          onTextDelta: () => {},
          onSettled: (turnId: string, outcome: string) => quick.settled(turnId, outcome),
        }
      : {
          onStarted: (turnId: string) => orchestrator!.onTurnStarted(turnId),
          onActivity: (turnId: string, phase: string, detail?: string) =>
            orchestrator!.onModelPhase(turnId, phase as never, detail),
          onTextDelta: (turnId: string, text: string) =>
            orchestrator!.onModelTextDelta(turnId, text),
          onSettled: (turnId: string, outcome: string) =>
            orchestrator!.onTurnSettled(turnId, outcome as never),
        },
  );

  // The mirror is a delivery medium like iMessage: voice turns, cron briefs,
  // and recovery fires addressed to a mirror:* chat id are all spoken.
  ctx.channel.setDeliverer(async (text, turnId) => {
    // A handed-over answer, or what a helper of the full session came back with.
    if (quick && turnId) {
      if (!text.trim() || text.trim() === "[SILENT]") return { delivered: false, suppressed: true };
      if (quick.result(text, turnId)) return { delivered: true };
      // Nobody asked: it goes on the glass as any passive message does.
      return orchestrator!.deliver(text);
    }
    return orchestrator!.deliver(text, turnId);
  });

  // Sub-agents are spawned inside an MCP subprocess, so the daemon only ever
  // learns about them from the agents table. Without this the dock folds the
  // moment the spawning turn ends and a running job vanishes from the glass.
  const backgroundWatch = new MirrorBackgroundWatch({
    dataDir: config.paths.data_dir,
    sessionKey,
    onWork: (jobs) => orchestrator?.onBackgroundWork(jobs),
  });
  backgroundWatch.start();
  bridge.start();
  const { startReadyScreens } = await import("./src/ready.ts");
  const ready = startReadyScreens(config, { flush: () => bridge.flush() });
  const { startAhead } = await import("./src/ahead.ts");
  const ahead = startAhead(config, { store, flush: () => bridge.flush() });
  const { startResting } = await import("./src/resting.ts");
  const resting = startResting(config, { store, flush: () => bridge.flush() });
  log.info("mirror", "bridge starting", {
    endpoint: `ws://${mirrorConfig(config).host}:${mirrorConfig(config).port}`,
  });

  return {
    stop: async () => {
      ready.stop();
      ahead.stop();
      resting.stop();
      bridge.stop();
      quick?.close();
      store.close();
      const { stopLocalTts } = await import("./src/voice.ts");
      stopLocalTts();
    },
  };
}

/** How a handed task's message is known again when its turn starts. */
const HANDOVER = "mirror-handover-";

/** The quick voice in front of the full session (src/quick.ts). */
async function startQuick(
  config: Parameters<typeof mirrorConfig>[0],
  store: import("./src/store.ts").MirrorStore,
  orchestrator: import("./src/orchestrator.ts").MirrorOrchestrator,
  pipeline: import("../../src/channels/pipeline.ts").SessionPipeline,
  flush: () => void,
) {
  const { QuickLayer } = await import("./src/quick.ts");
  const { quickInstructions, mirrorHandover } = await import("./src/quick-brief.ts");
  const { ClaudeQuickModel } = await import("./src/quick-model.ts");
  const { quickModel, quickMemory } = await import("./src/quick-setup.ts");
  const sessionKey = mirrorConfig(config).session_key as SessionKey;
  // The ready screens, when that part is installed.
  const path = "./src/ready.ts";
  const ready = await import(path).catch(() => null);
  const { serveQuickTools } = await import("./src/quick-tools.ts");
  // The server needs the layer's handlers, and the layer the model that calls it.
  let quick: InstanceType<typeof QuickLayer> | null = null;
  const tools = serveQuickTools({
    show_screen: (input) => quick!.tools().show_screen(input),
    take_down: (input) => quick!.tools().take_down(input),
    timer: (input) => quick!.tools().timer(input),
    look_up: (input) => quick!.tools().look_up(input),
    hand_to_edmund: (input) => quick!.tools().hand_to_edmund(input),
  });
  const prompt = quickInstructions(config);
  quick = new QuickLayer({
    config,
    store,
    flush,
    host: orchestrator,
    model: quickModel(
      config,
      prompt,
      tools,
      new ClaudeQuickModel(mirrorConfig(config).quick_model, prompt, tools),
    ),
    memory: quickMemory(config),
    screens: ready
      ? {
          list: () =>
            (ready.readyScreens(config) as Array<string | { name: string }>).map((s) =>
              typeof s === "string" ? s : s.name,
            ),
          show: (name) => ready.showReadyScreen({ store, config }, name),
        }
      : null,
    handOver: (task, jobId) => {
      const now = Date.now();
      pipeline.enqueue(sessionKey, {
        rowId: now * 1_000,
        msgGuid: `${HANDOVER}${jobId}`,
        chatIdentifier: sessionKey,
        chatGuid: sessionKey,
        isGroup: false,
        ...mirrorHandover(task),
        fromMe: false,
        timestampMs: now,
        attachments: [],
        attachmentTranscripts: {},
        service: "mirror",
        replyToGuid: null,
        endpointed: true,
      });
    },
  });
  orchestrator.useBrain(quick);
  return quick;
}
