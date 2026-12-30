import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCK_TYPES } from "../integrations/mirror/src/blocks.ts";
import { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { contractDigest } from "../integrations/mirror/src/contract.ts";
import { contentForOlderScreen } from "../integrations/mirror/src/older-screen.ts";
import { MirrorContentSchema } from "../integrations/mirror/src/protocol.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { Config } from "../src/config/config.ts";

const dirs: string[] = [];

type Card = { id?: string; component?: string };
type Sent = { type?: string; id?: string; revision?: number; content?: Card; contents?: Card[] };

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function card(id: string, children: unknown[], title?: string) {
  return {
    id,
    page: "home",
    zone: "lower_third" as const,
    component: "blocks" as const,
    props: { ...(title ? { title } : {}), children } as never,
    lifespan: "session" as const,
    expiresAtMs: null,
  };
}

/** One of every drawn piece. */
const EVERY_PIECE: Record<string, unknown> = {
  text: { type: "text", text: "Porch" },
  figure: { type: "figure", value: "41", unit: "°", label: "Outside" },
  icon: { type: "icon", name: "rain", label: "Showers" },
  image: { type: "image", src: "https://example.com/a.png", alt: "A kite" },
  item: { type: "item", text: "Oats", fact: "2 bags" },
  bar: { type: "bar", value: 60, label: "Upload" },
  divider: { type: "divider" },
  steps: { type: "steps", labels: ["Sent", "Shipped"], current: 1 },
  columns: {
    type: "columns",
    bars: [
      { label: "Mon", value: 1 },
      { label: "Tue", value: 2 },
    ],
  },
  series: { type: "series", values: [3, 9], unit: "mm" },
  ring: { type: "ring", value: 3, max: 8, label: "Glasses" },
  month: { type: "month", month: "2030-04", marks: [{ day: 4 }] },
  map: { type: "map", marks: [{ lat: 10, lng: 10, label: "Depot" }] },
  hours: {
    type: "hours",
    hours: [
      { time: "1pm", icon: "sun", temp: 50 },
      { time: "2pm", icon: "cloud", temp: 49 },
    ],
  },
  timeline: { type: "timeline", events: [{ start: "09:00", end: "10:00", label: "Dentist" }] },
};

function converted(children: unknown[], title?: string) {
  const content = MirrorContentSchema.parse({
    ...card("demo:card", children, title),
    presentation: "widget",
    priority: 0,
    protected: false,
    revision: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
  });
  // What goes on the wire is checked again by the screen.
  return MirrorContentSchema.parse(contentForOlderScreen(content));
}

describe("a card for a screen that cannot draw it", () => {
  test("every drawn piece becomes something the old kinds accept", () => {
    const leaves = BLOCK_TYPES.filter((type) => type !== "row" && type !== "column");
    expect(Object.keys(EVERY_PIECE).sort()).toEqual(leaves.sort());
    for (const piece of Object.values(EVERY_PIECE)) {
      expect(["text_block", "list_card", "image_card"]).toContain(converted([piece]).component);
    }
  });

  test("keeps the words and numbers as rows", () => {
    const out = converted(
      [{ type: "row", children: [EVERY_PIECE.figure, EVERY_PIECE.item] }],
      "Morning",
    );
    expect(out.component).toBe("list_card");
    expect(out.props).toMatchObject({
      title: "Morning",
      items: [
        { text: "Outside", meta: "41°" },
        { text: "Oats", meta: "2 bags" },
      ],
    });
  });

  test("says how many rows did not fit", () => {
    const bars = Array.from({ length: 12 }, (_, i) => ({ label: `Day${i}`, value: i }));
    const out = converted([{ type: "columns", bars }]);
    const { items } = out.props as { items: { text: string }[] };
    expect(items.length).toBe(10);
    expect(items.at(-1)?.text).toBe("3 more");
  });
});

/** A pretend screen that accepts everything and says it speaks `contract`. */
function screen(contract: string | undefined) {
  const frames: Sent[] = [];
  /** The same connection, saying hello again as a restarted screen would. */
  let again: (next: string | undefined) => void = () => {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bunServer) {
      const upgraded = bunServer.upgrade(request, {
        headers: { "Sec-WebSocket-Protocol": "constellation-mirror-v2" },
      });
      return upgraded ? undefined : new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(socket) {
        const hello = { v: 2, type: "hello", node: "test-pi", revision: 0, protocol: 2 };
        again = (next) =>
          socket.send(JSON.stringify({ ...hello, ...(next ? { contract: next } : {}) }));
        again(contract);
      },
      message(socket, raw) {
        const frame = JSON.parse(String(raw));
        frames.push(frame);
        const ack = { v: 2, type: "ack", replyTo: frame.id, status: "accepted" };
        socket.send(JSON.stringify({ ...ack, revision: frame.revision ?? 0 }));
      },
    },
  });
  return { frames, server, hello: (next: string | undefined) => again(next) };
}

/** The cards sent: one in the first snapshot, one added once connected. */
async function sentTo(contract: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "edmund-mirror-older-"));
  dirs.push(dir);
  const store = new MirrorStore(dir);
  store.upsertContent(card("demo:first", [EVERY_PIECE.figure, EVERY_PIECE.item]));
  const { frames, server } = screen(contract);
  const config = { mirror: { host: "127.0.0.1", port: server.port, token: "test-token" } };
  const bridge = new MirrorBridge(config as Config, store, {});
  try {
    bridge.start();
    await until(() => store.listReadyOutbox().length === 0);
    store.upsertContent(card("demo:second", [EVERY_PIECE.bar, EVERY_PIECE.item]));
    await until(() => frames.some((f) => f.content?.id === "demo:second"));
    return frames;
  } finally {
    bridge.stop();
    store.close();
    server.stop(true);
  }
}

const components = (frames: Sent[]) =>
  frames
    .flatMap((f) => (f.type === "snapshot" ? (f.contents ?? []) : f.content ? [f.content] : []))
    .filter((c) => String(c.id).startsWith("demo:"))
    .map((c) => `${c.id} ${c.component}`);

describe("MirrorBridge and the screen's contract", () => {
  test("an older screen is never sent the new kind", async () => {
    const sent = components(await sentTo("7261913269baf90a"));
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.filter((c) => c.endsWith(" blocks"))).toEqual([]);
    expect(sent).toContain("demo:second list_card");
  });

  test("a screen that reports nothing is taken for an older one", async () => {
    const sent = components(await sentTo(undefined));
    expect(sent.filter((c) => c.endsWith(" blocks"))).toEqual([]);
    expect(sent).toContain("demo:second list_card");
  });

  test("a current screen gets the card whole, the first time", async () => {
    const sent = components(await sentTo(contractDigest()));
    expect(sent.filter((c) => !c.endsWith(" blocks"))).toEqual([]);
    expect(sent).toContain("demo:second blocks");
  });
});

describe("a screen that changes under the same connection", () => {
  test("is sent the picture again in its own kinds, both ways", async () => {
    const dir = mkdtempSync(join(tmpdir(), "edmund-mirror-older-"));
    dirs.push(dir);
    const store = new MirrorStore(dir);
    store.upsertContent(card("demo:first", [EVERY_PIECE.figure, EVERY_PIECE.item]));
    const { frames, server, hello } = screen(contractDigest());
    const config = { mirror: { host: "127.0.0.1", port: server.port, token: "test-token" } };
    const bridge = new MirrorBridge(config as Config, store, {});
    const last = () => components(frames).at(-1);
    try {
      bridge.start();
      await until(() => store.listReadyOutbox().length === 0 && last() === "demo:first blocks");
      hello("7261913269baf90a");
      await until(() => last() === "demo:first list_card");
      hello(contractDigest());
      await until(() => last() === "demo:first blocks");
    } finally {
      bridge.stop();
      store.close();
      server.stop(true);
    }
  });
});

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for mirror bridge state");
    await Bun.sleep(10);
  }
}
