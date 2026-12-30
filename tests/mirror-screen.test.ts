import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ScreenReport, describeReport } from "../integrations/mirror/src/screen.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import { mirrorTools } from "../integrations/mirror/tools.ts";

const TOKEN = "screen-test-token-000000";
let dataDir: string;
let report: ScreenReport | null;
let asked: { path: string; auth: string | null }[];
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "mirror-screen-"));
  report = null;
  asked = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      asked.push({ path: url.pathname + url.search, auth: req.headers.get("authorization") });
      if (url.pathname === "/layout") return Response.json({ ok: true, screens: 1, report });
      if (url.pathname === "/screen.png") return new Response(new Uint8Array([137, 80, 78, 71]));
      if (url.pathname === "/preview") {
        const { content } = (await req.json()) as { content: { id: string } };
        return Response.json({
          ok: true,
          png: "UE5H",
          report: screen([{ id: content.id, component: "blocks", status: "shown" }]),
        });
      }
      return new Response("no", { status: 404 });
    },
  });
});
afterEach(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const screen = (items: ScreenReport["items"]): ScreenReport => ({
  revision: 1,
  page: "home",
  width: 1080,
  height: 1920,
  conversation: false,
  items,
});

const call = async (name: string, args: unknown, port = server.port) => {
  const config = {
    paths: { data_dir: dataDir },
    mirror: { enabled: true, host: "127.0.0.1", port, token: TOKEN },
  } as never;
  const tool = mirrorTools({ config, dataDir, sessionKey: "mirror:test" } as never).find(
    (t) => t.name === name,
  )!;
  return tool.handler(tool.inputSchema.parse(args));
};
const textOf = async (name: string, args: unknown, port?: number) =>
  (await call(name, args, port)).content
    .map((c) => (c.type === "text" ? c.text : `[${c.mimeType}]`))
    .join("\n");

const table = {
  id: "dinners",
  component: "table",
  props: { columns: ["Dinner"], rows: Array(8).fill(["Tilapia"]) },
};

describe("the answer says what happened on the glass", () => {
  test("cut rows are counted and saying it is up is forbidden", async () => {
    report = screen([
      {
        id: "dinners",
        component: "table",
        status: "cut",
        reason: "5 of 8 rows missing",
        touches: ["conversation"],
      },
    ]);
    const answer = await textOf("render_mirror_content", table);
    expect(answer).toContain("dinners (table): CUT: 5 of 8 rows missing");
    expect(answer).toContain("overlaps conversation");
    expect(answer).toContain("Do NOT say it is up");
    expect(asked[0]!.path).toContain("since=1");
    expect(asked[0]!.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("a mirror that does not answer is not reported as success", async () => {
    const answer = await textOf("render_mirror_content", table, 1);
    expect(answer).toContain("queued dinners");
    expect(answer).toContain("NOT CHECKED");
    expect(answer).toContain("do not say it is up");
  });

  test("an item the screen does not list is waiting", () => {
    expect(describeReport(screen([]), "dinners")).toContain("WAITING");
  });

  test("removal is confirmed from the screen", async () => {
    await call("render_mirror_content", table);
    report = screen([]);
    expect(await textOf("remove_mirror_content", { id: "dinners" })).toContain(
      "dinners is off the glass",
    );
  });
});

describe("looking", () => {
  test("look_at_mirror returns the screen's own pixels and the report", async () => {
    report = screen([{ id: "weather", component: "weather", status: "shown" }]);
    const answer = await textOf("look_at_mirror", {});
    expect(answer).toContain("weather (weather): shown whole");
    expect(answer).toContain("[image/png]");
    expect(asked.map((a) => a.path)).toContain("/screen.png");
  });

  test("a try-out puts nothing in the store", async () => {
    const answer = await textOf("preview_mirror_content", {
      id: "try",
      component: "blocks",
      props: { children: [{ type: "figure", value: "8" }] },
    });
    expect(answer).toContain("IN THE TRY-OUT");
    expect(answer).toContain("[image/png]");
    const store = new MirrorStore(dataDir);
    expect(store.getContent("try")).toBeNull();
    expect(store.revision).toBe(0);
    store.close();
  });
});

describe("moving by hand", () => {
  const withStore = <T>(fn: (s: MirrorStore) => T) => {
    const store = new MirrorStore(dataDir);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };

  test("a choice survives a restart and a new send of the same id", async () => {
    await call("render_mirror_content", table);
    await call("move_mirror_content", { id: "dinners", place: "bottom", size: "large" });
    await call("update_mirror_content", table);
    const content = withStore((s) => s.getContent("dinners"))!;
    expect(content.manual).toMatchObject({ place: "bottom", size: "large" });
    expect(content.manual!.at).toBeGreaterThan(0);
    expect(
      withStore((s) => s.snapshot().contents.find((c) => c.id === "dinners")!.manual!.place),
    ).toBe("bottom");
  });

  test("keep stops it running out, and automatic gives the clock back", async () => {
    await call("render_mirror_content", {
      ...table,
      lifespan: { mode: "ephemeral", ttl_seconds: 60 },
    });
    const expiry = withStore((s) => s.getContent("dinners")!.expiresAtMs)!;
    await call("move_mirror_content", { id: "dinners", keep: true });
    expect(withStore((s) => s.getContent("dinners")!.expiresAtMs)).toBeNull();
    expect(withStore((s) => s.pruneExpired(expiry + 1_000))).toEqual([]);
    await call("move_mirror_content", { id: "dinners", automatic: true });
    const after = withStore((s) => s.getContent("dinners")!);
    expect(after.manual).toBeUndefined();
    expect(after.expiresAtMs).toBe(expiry);
  });

  test("only what was asked changes, and unknown ids are said so", async () => {
    await call("render_mirror_content", table);
    await call("move_mirror_content", { id: "dinners", size: "small", hidden: true });
    await call("move_mirror_content", { id: "dinners", hidden: false });
    expect(withStore((s) => s.getContent("dinners")!.manual)).toEqual({ size: "small" });
    expect(await textOf("move_mirror_content", { id: "nope", hidden: true })).toContain(
      "nope not found",
    );
  });
});
