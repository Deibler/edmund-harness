/** The settings page a person opens from their link: what it is given, and who it counts against. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { portalRoutes } from "../dashboard/server/routes/portal.ts";
import { GhostPrefsStore } from "../src/ghost/prefs.ts";
import { portalPath } from "../src/portal/token.ts";
import { StateStore } from "../src/sessions/store.ts";
import { ChatWorld, dmOf, keyOf } from "./helpers/chat-world.ts";

const WHO = "+15550100042";
const SECRET = Buffer.alloc(32, 3);

let world: ChatWorld;
let state: StateStore;
let prefs: GhostPrefsStore;
let app: ReturnType<typeof portalRoutes>;
beforeEach(() => {
  world = new ChatWorld({} as never);
  world.chat(dmOf(WHO), [WHO]);
  state = new StateStore(world.dataDir);
  prefs = new GhostPrefsStore(world.dataDir);
  app = portalRoutes({ ...world.deps, secret: SECRET, state, prefs });
});
afterEach(() => {
  prefs.close();
  state.close();
  world.close();
});

const link = portalPath(SECRET, keyOf(WHO)).replace(/^\/u/, "");
const from = (address: string) => ({ requestIP: () => ({ address }) });
const get = (path = "", headers: Record<string, string> = {}, env = from("192.0.2.20")) =>
  app.request(`${link}${path}`, { headers }, env);

test("a scheduled job reaches the page as what it is called, never as the words written for the model", async () => {
  world.deps.crons.create({
    sessionKey: keyOf(WHO),
    systemEvent: "Look up OPERATOR-ONLY notes, then text them.",
    schedule: { kind: "once", atMs: Date.now() + 3_600_000 },
  });
  for (const path of ["", "/data"]) {
    const page = await get(path);
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain("Something Edmund will do");
    expect(text).not.toContain("OPERATOR-ONLY");
  }
});

test("the plain page's own script can be read by a browser", async () => {
  const page = await (await get()).text();
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(scripts.length).toBeGreaterThan(0);
  const parser = new Bun.Transpiler({ loader: "js" });
  for (const script of scripts) expect(() => parser.transformSync(script)).not.toThrow();
  expect(page).toContain("record of past turns");
});

test("a caller cannot start its count again by writing another address in a header", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 61; i++) {
    const page = await get("/data", { "cf-connecting-ip": `198.51.100.${i}` });
    statuses.push(page.status);
  }
  expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
  expect(statuses[60]).toBe(404);
  // Through the tunnel the header is the only thing that tells two people apart.
  const tunnel = from("127.0.0.1");
  expect((await get("/data", { "cf-connecting-ip": "198.51.100.1" }, tunnel)).status).toBe(200);
});
