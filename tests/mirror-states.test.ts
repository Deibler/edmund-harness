/**
 * The mirror's two states: what somebody asked for takes the glass and fades
 * back; everything else is passive and takes turns.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMirrorRefresh } from "../integrations/mirror/refresh.ts";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import { type ScreenReport, describeReport } from "../integrations/mirror/src/screen.ts";
import { clearsTheGlass, isAsked, spokenMirrorCommand } from "../integrations/mirror/src/states.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import { mirrorTools } from "../integrations/mirror/tools.ts";
import type { SessionPipeline } from "../src/channels/pipeline.ts";
import { noteTurnStart } from "../src/sessions/turn-origin.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const TOKEN = "states-test-token-000000";
let dataDir: string;
let report: ScreenReport | null;
let server: ReturnType<typeof Bun.serve>;
/** What the screen was last asked to have drawn. */
let askedSince: number;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "mirror-states-"));
  report = null;
  askedSince = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      askedSince = Number(new URL(request.url).searchParams.get("since")) || askedSince;
      return Response.json({ ok: true, screens: report ? 1 : 0, report });
    },
  });
});
afterEach(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const configAt = (port = server.port) =>
  ({
    paths: { data_dir: dataDir },
    mirror: {
      enabled: true,
      host: "127.0.0.1",
      port,
      token: TOKEN,
      session_key: "mirror:pi-4",
      default_ttl_seconds: 300,
    },
    alerts: { operator_handle: "" },
  }) as never;

const call = async (name: string, args: unknown, sessionKey = "mirror:pi-4", port?: number) => {
  const tools = mirrorTools({ config: configAt(port), dataDir, sessionKey } as never);
  const tool = tools.find((t) => t.name === name)!;
  const out = await tool.handler(tool.inputSchema.parse(args));
  return out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
};

const withStore = <T>(fn: (s: MirrorStore) => T) => {
  const store = new MirrorStore(dataDir);
  try {
    return fn(store);
  } finally {
    store.close();
  }
};
const item = (id: string) => withStore((s) => s.getContent(id));
const secondsLeft = (id: string) => Math.round((item(id)!.expiresAtMs! - Date.now()) / 1000);
const ids = () =>
  withStore((s) => s.listContent().map((c) => c.id))
    .filter((id) => !id.startsWith("system:"))
    .sort();

const rain = (id: string, extra: object = {}) => ({
  id,
  component: "blocks",
  props: { children: [{ type: "figure", value: "5.75" }] },
  ...extra,
});
const timer = (id: string, endsAtMs: number) => ({
  id,
  component: "timer",
  props: { label: "Rice", endsAtMs },
});
const recipe = {
  id: "cook",
  component: "recipe",
  intent: "focus",
  props: { title: "Tilapia", ingredients: ["fish"], steps: ["sear it"] },
};
const onScreen = (...shown: string[]) => {
  report = {
    revision: 1_000_000,
    page: "home",
    width: 1080,
    height: 1920,
    conversation: false,
    items: shown.map((id) => ({ id, component: "blocks", status: "shown" as const })),
  };
};

describe("which state a thing goes up in", () => {
  test("an answer is asked, with a long safety expiry the screen never reaches", async () => {
    await call("render_mirror_content", rain("a"));
    expect(isAsked(item("a")!)).toBe(true);
    expect(secondsLeft("a")).toBe(3_600);
  });

  test("a short ttl is not honoured: the screen counts the stay", async () => {
    await call(
      "render_mirror_content",
      rain("a", { lifespan: { mode: "ephemeral", ttl_seconds: 30 } }),
    );
    expect(secondsLeft("a")).toBe(3_600);
  });

  test("something in use is capped at a day", async () => {
    await call("render_mirror_content", timer("t", Date.now() + 60_000));
    await call("render_mirror_content", recipe);
    expect(secondsLeft("t")).toBe(86_400);
    expect(item("cook")!.presentation).toBe("page");
    expect(secondsLeft("cook")).toBe(86_400);
  });

  test("what a schedule or a helper puts up is passive", async () => {
    noteTurnStart(dataDir, "imessage:dm:x", "morning-weather");
    await call("render_mirror_content", rain("cron"), "imessage:dm:x");
    await call("render_mirror_content", rain("helper"), "agent:one");
    for (const id of ["cron", "helper"]) {
      expect(isAsked(item(id)!)).toBe(false);
      expect(item(id)!.expiresAtMs).toBeNull();
    }
    // The next turn is somebody writing: what they ask for is asked.
    noteTurnStart(dataDir, "imessage:dm:x", null);
    await call("render_mirror_content", rain("asked"), "imessage:dm:x");
    expect(isAsked(item("asked")!)).toBe(true);
  });

  test("the editor's widgets are passive although they expire; its page is not", () => {
    const kept = { lifespan: "ephemeral", presentation: "widget" } as const;
    expect(isAsked({ ...kept, id: "ed:lead" })).toBe(false);
    expect(isAsked({ ...kept, id: "ed:lead", presentation: "page" })).toBe(true);
    expect(isAsked({ ...kept, id: "edwin" })).toBe(true);
  });

  test("an answer that borrows the editor's kind of name gets its own", async () => {
    const said = await call("render_mirror_content", rain("ed:show-chart"));
    expect(item("ed:show-chart")).toBeNull();
    expect(isAsked(item("answer:show-chart")!)).toBe(true);
    expect(said).toContain("up as answer:show-chart");
    // The editor, on its schedule, and anybody who says it is background keep it.
    await call("render_mirror_content", rain("ed:lead", { intent: "ambient" }));
    expect(isAsked(item("ed:lead")!)).toBe(false);
    noteTurnStart(dataDir, "imessage:dm:x", "morning");
    await call("render_mirror_content", rain("ed:second"), "imessage:dm:x");
    expect(isAsked(item("ed:second")!)).toBe(false);
  });

  test("an update leaves a passive thing passive, and says so", async () => {
    await call("render_mirror_content", rain("weather", { intent: "ambient" }));
    const answer = await call("update_mirror_content", rain("weather"));
    expect(isAsked(item("weather")!)).toBe(false);
    expect(answer).toContain("send it under its own id");
  });

  test("a scheduled refresh never turns an item into an answer", async () => {
    await call("render_mirror_content", rain("weather", { intent: "ambient" }));
    expect(applyMirrorRefresh(dataDir, configAt(), rain("weather")).ok).toBe(true);
    expect(applyMirrorRefresh(dataDir, configAt(), rain("new")).ok).toBe(true);
    expect(isAsked(item("weather")!)).toBe(false);
    expect(isAsked(item("new")!)).toBe(false);
  });
});

describe("keep that up, go back, that's all: one call, no id", () => {
  const two = async () => {
    await call("render_mirror_content", rain("older"));
    await Bun.sleep(3);
    await call("render_mirror_content", rain("newer"));
    await call("render_mirror_content", rain("weather", { intent: "ambient" }));
  };
  const act = (action: string, port?: number) =>
    call("mirror_asked", { action }, "mirror:pi-4", port);

  test("the screen is right about what is up", async () => {
    await two();
    onScreen("older", "weather");
    await act("keep_up");
    expect(item("older")!.manual).toEqual({ keep: true });
    expect(item("older")!.expiresAtMs).toBeNull();
    expect(item("newer")!.manual).toBeUndefined();
  });

  test("go back removes the one showing and leaves the rest", async () => {
    await two();
    onScreen("newer");
    expect(await act("go_back")).toContain("GONE: newer");
    expect(ids()).toEqual(["older", "weather"]);
  });

  test("asks for the report of what is stored now, not the last one drawn", async () => {
    await two();
    onScreen("newer");
    const stored = withStore((s) => s.revision);
    askedSince = 0;
    await act("go_back");
    expect(askedSince).toBeGreaterThanOrEqual(stored);
  });

  test("when the screen shows nothing asked, nothing is removed", async () => {
    await two();
    onScreen("weather");
    expect(await act("go_back")).toContain("Nothing that was asked for");
    expect(await act("keep_up")).toContain("Nothing that was asked for");
    expect(ids()).toEqual(["newer", "older", "weather"]);
  });

  test("with no screen to ask, the newest answer stands in", async () => {
    await two();
    await act("go_back", 1);
    expect(ids()).toEqual(["older", "weather"]);
  });

  test("that's all leaves a recipe, takes a finished timer and a full-page list", async () => {
    await call("render_mirror_content", recipe);
    await call("render_mirror_content", timer("done", Date.now() - 1_000));
    await call("render_mirror_content", { ...rain("page"), intent: "focus" });
    await act("thats_all");
    expect(ids()).toEqual(["cook"]);
  });

  test("that's all clears answers, not kept things or a running timer", async () => {
    await two();
    await call("render_mirror_content", timer("rice", Date.now() + 60_000));
    await call("move_mirror_content", { id: "older", keep: true });
    await act("thats_all");
    expect(ids()).toEqual(["older", "rice", "weather"]);
  });

  test("keep ends when the answer goes, but size stays", async () => {
    await two();
    await call("move_mirror_content", { id: "newer", keep: true, size: "large" });
    onScreen("newer");
    await act("go_back");
    await call("render_mirror_content", rain("newer"));
    expect(item("newer")!.manual).toEqual({ size: "large" });
  });
});

test("what the report says about something not showing", () => {
  const waiting = (reason: string): ScreenReport => ({
    revision: 1,
    page: "home",
    width: 1080,
    height: 1920,
    conversation: false,
    items: [{ id: "a", component: "blocks", status: "waiting", reason }],
  });
  const turn = describeReport(waiting("waiting its turn"), "a");
  expect(turn).toContain("WAITING");
  expect(turn).toContain("say it will come up");
  expect(describeReport(waiting("gone: its time on the glass is up"), "a")).toContain(
    "GONE from the glass",
  );
});

test("which spoken words act at once", () => {
  for (const said of [
    "keep that up",
    "Keep that up, please.",
    "can you leave it on the screen",
    "hold that there for a minute",
  ]) {
    expect(spokenMirrorCommand(said)).toBe("keep_up");
  }
  expect(spokenMirrorCommand("go back, Edmund")).toBe("go_back");
  for (const said of [
    "go back to Tuesday's recipe",
    "keep that in mind",
    "should I keep it up there or not",
    "thanks",
  ]) {
    expect(spokenMirrorCommand(said)).toBeNull();
  }
  expect(["that's all", "that’s it, thanks", "never mind", "nevermind"].every(clearsTheGlass)).toBe(
    true,
  );
  expect(["thanks", "bye", "stop", "go back"].some(clearsTheGlass)).toBe(false);
});

describe("by voice, without the model", () => {
  const speak = async (...heard: string[]) => {
    const enqueued: string[] = [];
    const store = new MirrorStore(dataDir);
    const orchestrator = new MirrorOrchestrator({
      config: configAt(),
      store,
      pipeline: {
        enqueue: (_key: string, message: { text: string }) => enqueued.push(message.text),
        cancelQueued: () => 0,
      } as unknown as SessionPipeline,
      bridge: new Proxy({}, { get: () => async () => ({ delivered: true }) }) as MirrorBridge,
      interruptModel: () => true,
      voice: {
        transcribe: async () => heard.shift() ?? "",
        synthesize: async () => ({ base64: "YXVkaW8=", format: "wav" }),
      },
    });
    for (let i = heard.length; i > 0; i--) {
      orchestrator.onWake({ score: 0.9, label: "edmund" });
      await orchestrator.onUtterance("wav", `u${i}`);
      await Bun.sleep(40);
    }
    store.close();
    return enqueued;
  };
  const up = async () => {
    await call("render_mirror_content", rain("list"));
    await call("render_mirror_content", recipe);
  };

  test("that's all clears the answer and leaves what is in use", async () => {
    await up();
    expect(await speak("Edmund, that's all")).toEqual([]);
    expect(ids()).toEqual(["cook"]);
  });

  test("spoken closers follow the same rule as the tool", async () => {
    await call("render_mirror_content", recipe);
    await call("render_mirror_content", timer("done", Date.now() - 1_000));
    await call("render_mirror_content", { ...rain("page"), intent: "focus" });
    await speak("Edmund, never mind");
    expect(ids()).toEqual(["cook"]);
  });

  test("thanks clears nothing", async () => {
    await up();
    await speak("Edmund, thanks");
    expect(ids()).toEqual(["cook", "list"]);
  });

  test("keep that up and go back act on what the screen shows", async () => {
    await up();
    onScreen("list");
    expect(await speak("And keep that up")).toEqual([]);
    expect(item("list")!.manual).toEqual({ keep: true });
    expect(await speak("Edmund, go back")).toEqual([]);
    expect(ids()).toEqual(["cook"]);
  });

  test("a misheard name in front of a command does not send it to the model", async () => {
    await up();
    onScreen("list");
    expect(await speak("Edwin, go back")).toEqual([]);
    expect(ids()).toEqual(["cook"]);
    expect(await speak("Edwin, what is next?")).toEqual(["Edwin, what is next?"]);
  });

  test("with nothing asked on the glass the words go to the model", async () => {
    await call("render_mirror_content", rain("list"));
    onScreen();
    expect(await speak("Edmund, go back")).toEqual(["go back"]);
    expect(ids()).toEqual(["list"]);
  });
});
