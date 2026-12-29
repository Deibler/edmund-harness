/** What stands in front of the public servers: it turns a flood away before a line is written about it. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startChatSite } from "../dashboard/server/chat/site.ts";
import * as dashboardConfig from "../dashboard/server/config.ts";
import { loadPortalSecret } from "../src/portal/token.ts";
import { withAccessLog } from "../src/util/access-log.ts";
import { type ChannelRecord, readChannel } from "../src/util/log-files.ts";
import { installLogSink, uninstallLogSink } from "../src/util/log-sink.ts";
import { withCrowdLimit } from "../src/web/crowd.ts";
import { accessFor } from "../src/webchat/access.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, keyOf } from "./helpers/chat-world.ts";

let logs: string;
beforeEach(() => {
  logs = mkdtempSync(join(tmpdir(), "edmund-crowd-"));
  installLogSink(logs, "", "test.log", { echo: false, instrument: false });
});
afterEach(() => {
  uninstallLogSink();
  rmSync(logs, { recursive: true, force: true });
});
const records = (channel: "net-in" | "security"): ChannelRecord[] =>
  readChannel(logs, channel, Date.now() - 60_000, Date.now() + 1_000);

/** A server that finds nothing, limited to 5 a minute from one caller and 8 in all. */
function door(evenSo: (req: Request) => boolean = () => false) {
  let now = 1_000_000;
  const answer = withAccessLog(
    { name: "site", closed: () => false },
    async () => new Response("no", { status: 404 }),
  );
  const limited = withCrowdLimit("site", answer, {
    evenSo,
    perCaller: 5,
    inAll: 8,
    now: () => now,
  });
  let asked = 0;
  return {
    pass: (ms: number) => {
      now += ms;
    },
    ask: async (from: string, headers: Record<string, string> = {}) => {
      const req = new Request(`https://site.example.com/${++asked}`, {
        headers: { "cf-connecting-ip": from, ...headers },
      });
      return (await limited(req, undefined)).status;
    },
  };
}

describe("a crowd at the door", () => {
  test("one caller is turned away past their limit, and only they are", async () => {
    const { ask, pass } = door();
    for (let i = 0; i < 5; i++) expect(await ask("192.0.2.1")).toBe(404);
    expect(await ask("192.0.2.1")).toBe(429);
    expect(await ask("192.0.2.2")).toBe(404);
    pass(60_001);
    expect(await ask("192.0.2.1")).toBe(404);
  });

  test("every address of one line is one caller", async () => {
    const { ask } = door();
    for (let i = 0; i < 5; i++) await ask(`2001:db8:0:1::${i}`);
    expect(await ask("2001:db8:0:1:ffff::1")).toBe(429);
    expect(await ask("2001:db8:0:2::1")).toBe(404);
  });

  test("those this is for are let in when strangers fill the place", async () => {
    const { ask } = door((req) => req.headers.has("x-known"));
    for (let i = 0; i < 8; i++) await ask(`192.0.2.${i}`);
    expect(await ask("192.0.2.100")).toBe(429);
    expect(await ask("192.0.2.100", { "x-known": "1" })).toBe(404);
    // Known or not, one caller has a limit.
    for (let i = 0; i < 4; i++) await ask("192.0.2.101", { "x-known": "1" });
    expect(await ask("192.0.2.101", { "x-known": "1" })).toBe(404);
    expect(await ask("192.0.2.101", { "x-known": "1" })).toBe(429);
  });

  test("being turned away leaves one line a minute, not one each", async () => {
    const { ask, pass } = door();
    for (let i = 0; i < 200; i++) await ask("192.0.2.1");
    const floods = () => records("security").filter((r) => r.msg.includes("refused unread"));
    expect(records("net-in")).toHaveLength(5);
    expect(floods()).toHaveLength(1);
    pass(60_001);
    for (let i = 0; i < 6; i++) await ask("192.0.2.1");
    expect(floods().map((r) => r.fields?.requests)).toEqual([1, 195]);
  });
});

/**
 * What the website gives its server to answer with, and a browser signed in
 * to it. No port is opened: tens of thousands of real connections would use
 * up the ones this Mac has for everything else.
 */
async function onTheWebsite(
  act: (ask: (from: string, cookie?: string) => Promise<number>, cookie: string) => Promise<void>,
): Promise<void> {
  const { world } = new ChatSite();
  const { config, dataDir } = world.deps;
  let answer: (req: Request, server: unknown) => Promise<Response>;
  const serve = spyOn(Bun, "serve").mockImplementation(((o: { fetch: typeof answer }) => {
    answer = o.fetch;
    return { port: 1, stop: () => {} };
  }) as never);
  // The site asks who may use it with the config file as it is, which here is this Mac's own.
  const file = spyOn(dashboardConfig, "getConfig").mockReturnValue(config);
  const site = startChatSite(world.deps);
  serve.mockRestore();
  const access = accessFor(config.webchat, dataDir, loadPortalSecret(dataDir));
  const { token } = access.addDevice(keyOf(PEOPLE.operator.handle), "Test browser");
  try {
    await act(async (from, cookie) => {
      const req = new Request("http://chat.example.com/api/start", {
        headers: {
          host: "chat.example.com",
          "cf-connecting-ip": from,
          "sec-fetch-site": "same-origin",
          ...(cookie ? { cookie } : {}),
        },
      });
      return (await answer(req, undefined)).status;
    }, `__Host-chat=${token}`);
  } finally {
    file.mockRestore();
    access.close();
    site?.stop();
    world.close();
  }
}

/** Ask for this many, a hundred at a time. What came back, counted. */
async function many(n: number, ask: (i: number) => Promise<number>) {
  const counts: Record<number, number> = {};
  for (let i = 0; i < n; i += 100) {
    const all = await Promise.all(Array.from({ length: 100 }, (_, k) => ask(i + k)));
    for (const status of all) counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

test("the website itself stands behind it, with room for a whole office", async () => {
  await onTheWebsite(async (ask) => {
    expect(await many(3_000, () => ask("192.0.2.1"))).toEqual({ 401: 3_000 });
    expect(await many(100, () => ask("192.0.2.1"))).toEqual({ 429: 100 });
    expect(await ask("192.0.2.2")).toBe(401);
  });
}, 20_000);

test("and a signed-in browser is let in there while strangers fill it", async () => {
  await onTheWebsite(async (ask, cookie) => {
    const stranger = (i: number) =>
      ask(`2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`);
    expect(await many(30_000, stranger)).toEqual({ 401: 30_000 });
    expect(await ask("192.0.2.1")).toBe(429);
    expect(await ask("192.0.2.1", "__Host-chat=made-up")).toBe(429);
    expect(await ask("192.0.2.1", cookie)).toBe(200);
  });
}, 30_000);

test("so does the portal, which never turns a payment away for strangers", async () => {
  const main = await Bun.file(join(import.meta.dir, "../dashboard/server/main.ts")).text();
  expect(main).toMatch(
    /fetch: withCrowdLimit\(\s*"portal",\s*withAccessLog\(\{ name: "portal", closed \}/,
  );
  expect(main).toMatch(/evenSo: \(req\) => new URL\(req\.url\)\.pathname\.startsWith\("\/pay\/"\)/);
});
