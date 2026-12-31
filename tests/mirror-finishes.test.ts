/**
 * A request always finishes: talking over it adds to it, only a clear stop
 * cancels, and nothing ends without being said or shown.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import { callsItOff, conversationIntent } from "../integrations/mirror/src/utterance.ts";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import type { Config } from "../src/config/config.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

function rig(words: string[], options: { joins?: boolean; cards?: () => unknown[] } = {}) {
  const queued: string[] = [];
  const added: string[] = [];
  const said: string[] = [];
  const cards: Array<{ props: { text: string } }> = [];
  const interrupted: string[] = [];
  const orchestrator = new MirrorOrchestrator({
    config: {
      mirror: { session_key: "mirror:pi-4", followup_window: true, default_ttl_seconds: 300 },
      alerts: { operator_handle: "" },
    } as Config,
    pipeline: {
      enqueue: (_: string, m: { text: string }) => queued.push(m.text),
      cancelQueued: () => 0,
    } as unknown as SessionPipeline,
    bridge: {
      setOverlay: async () => ({ delivered: true }),
      playAudio: async (a: { text?: string }) => {
        said.push(a.text ?? "");
        return { delivered: true };
      },
      requestFollowup: async () => ({ delivered: true }),
      resumeAudio: async () => ({ delivered: true }),
      stopAudio: async () => ({ delivered: true }),
    } as unknown as MirrorBridge,
    store: {
      upsertContent: (c: { props: { text: string } }) => cards.push(c),
      removeContent: () => true,
      listContent: () => options.cards?.() ?? [],
    } as unknown as MirrorStore,
    interruptModel: (why) => interrupted.push(why) > 0,
    addToTurn: async (text) => {
      added.push(text);
      return options.joins ?? true;
    },
    voice: {
      transcribe: async () => words.shift() ?? "",
      synthesize: async () => ({ base64: "YQ==", format: "wav" }),
    },
  });
  const ask = async (id: string) => {
    orchestrator.onWake({ score: 0.9 });
    await orchestrator.onUtterance("wav", id);
    await Bun.sleep(1);
  };
  return { orchestrator, queued, added, said, cards, interrupted, ask };
}

describe("talking over a request", () => {
  test("goes to the running turn, not to a new one", async () => {
    const r = rig(["Edmund, plan dinner", "Edmund, make it vegetarian"]);
    await r.ask("one");
    r.orchestrator.onTurnStarted("t1");
    await r.ask("two");
    expect(r.interrupted).toEqual([]);
    expect(r.queued).toEqual(["plan dinner"]);
    expect(r.added[0]).toContain("make it vegetarian");
  });

  test("waits for a turn of its own when the running one can no longer take it", async () => {
    const r = rig(["Edmund, plan dinner", "Edmund, make it vegetarian"], { joins: false });
    await r.ask("one");
    r.orchestrator.onTurnStarted("t1");
    await r.ask("two");
    expect(r.queued).toEqual(["plan dinner", "make it vegetarian"]);
  });

  test("never mind cancels", async () => {
    const r = rig(["Edmund, plan dinner", "Edmund, never mind"]);
    await r.ask("one");
    r.orchestrator.onTurnStarted("t1");
    await r.ask("two");
    expect(r.interrupted).toEqual(["mirror user said stop"]);
    expect(await r.orchestrator.deliver("Here is dinner.", "t1")).toMatchObject({
      suppressed: true,
    });
  });

  test("hesitations can precede a dismissal without swallowing a request", () => {
    expect(conversationIntent("Uh, never mind.")).toBe("stop");
    expect(conversationIntent("Eh, forget it.")).toBe("stop");
    expect(conversationIntent("Um, never mind the forecast, open tides.")).toBe("message");
    expect(conversationIntent("Call it never mind.")).toBe("message");
  });

  test("only clear words call something off", () => {
    for (const words of ["never mind", "nevermind that", "no, forget it", "stop talking"]) {
      expect(conversationIntent(words)).toBe("stop");
    }
    expect(callsItOff("never mind the weather, show the radar")).toBe(true);
    for (const words of ["cancel that timer", "forget about my three o'clock", "stop the music"]) {
      expect(callsItOff(words)).toBe(false);
      expect(conversationIntent(words)).toBe("message");
    }
  });
});

describe("no silent ending", () => {
  test("a card put up with nothing said is announced, even after Close", async () => {
    let up: unknown[] = [];
    const r = rig(["Edmund, show the radar"], { cards: () => up });
    await r.ask("one");
    r.orchestrator.onTurnStarted("t1");
    up = [{ id: "radar", presentation: "page", updatedAtMs: Date.now(), revision: 1 }];
    r.orchestrator.closeConversation();
    await r.orchestrator.onTurnSettled("t1", "tool-only");
    expect(r.said).toEqual(["It's on the screen."]);
  });

  test("a turn that ends with nothing says so", async () => {
    const r = rig(["Edmund, plan dinner"]);
    await r.ask("one");
    r.orchestrator.onTurnStarted("t1");
    await r.orchestrator.onTurnSettled("t1", "silent");
    expect(r.said).toEqual(["Sorry, I didn't get an answer for that."]);
  });

  test("an answer that takes twelve minutes is still spoken", async () => {
    const r = rig(["Edmund, plan the week"]);
    try {
      await r.ask("one");
      r.orchestrator.onTurnStarted("t1");
      setSystemTime(new Date(Date.now() + 12 * 60_000));
      await r.orchestrator.deliver("The week is planned.", "t1");
      expect(r.said).toEqual(["The week is planned."]);
    } finally {
      setSystemTime();
    }
  });
});
