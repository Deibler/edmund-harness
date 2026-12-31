/** Who gets into the website, and what every request has to pass. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callerOf } from "../dashboard/server/chat/guard.ts";
import { browserLabel, hinted } from "../dashboard/server/chat/signin.ts";
import { admission } from "../dashboard/server/chat/site.ts";
import type { LibraryItem } from "../dashboard/server/chat/types.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { blockForTest } from "../src/sessions/blocked.ts";
import { type Shell, lockdownOff, lockdownOn } from "../src/watch/lockdown.ts";
import { mayUseWebsite, siteOrigin, websiteRefusal } from "../src/webchat/admission.ts";
import { webChatDbPath } from "../src/webchat/store.ts";
import { ChatSite, ORIGIN } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const OPERATOR = PEOPLE.operator.handle;
const noShell: Shell = () => ({ ok: true, out: "" });
const API = [
  "/api/start",
  "/api/sign-ins",
  "/api/library",
  "/api/notes",
  "/api/schedules",
  "/api/agents/x",
  "/api/tasks/x/messages",
  "/api/topics/x",
  "/api/messages",
  "/api/search?q=a",
  "/api/live",
  "/files/text/1",
  "/files/website/x/0",
];

let site: ChatSite;
let now: number;
beforeEach(() => {
  now = Date.now();
  site = new ChatSite({ now: () => now });
});
afterEach(() => site.close());

describe("a request that should not be answered", () => {
  test("nothing but the page itself answers without a sign-in", async () => {
    for (const path of API) expect([path, (await site.ask(path)).status]).toEqual([path, 401]);
    for (const path of ["messages", "stop", "uploads", "sign-out", "welcomed", "topics/x"].map(
      (p) => `/api/${p}`,
    )) {
      expect([path, (await site.ask(path, { json: {} })).status]).toEqual([path, 401]);
    }
    expect(site.daemon.submitted).toEqual([]);
  });

  test("no address of a file is under /api, where a page of them looks like an attack", async () => {
    const { cookie } = site.world.signIn(OPERATOR);
    site.world.deps.store.say({
      sessionKey: keyOf(OPERATOR),
      chatGuid: dmOf(OPERATOR),
      body: "here",
      files: [{ path: "/nowhere/a.png", name: "a.png", bytes: 1 }],
    });
    const { items } = await site.json<{ items: LibraryItem[] }>("/api/library", cookie);
    expect(items.map((i) => i.url.split("/")[1])).toEqual(["files"]);
    const elsewhere = { cookie, headers: { "sec-fetch-site": "cross-site" } };
    expect((await site.ask(items[0]!.url, elsewhere)).status).toBe(403);
  });

  test("only a browser that is signed in is told to ask ahead", async () => {
    // The refusal of any other was kept by the browser and given to the page as
    // its first answer after signing in: pressing Open did nothing (2026-12-23).
    const { cookie } = site.world.signIn(OPERATOR);
    const ahead = async (path: string, as?: string) =>
      (await site.ask(path, { cookie: as })).headers.get("link");
    expect(await ahead("/", cookie)).toContain("</api/start>");
    expect([
      await ahead("/"),
      await ahead("/", "__Host-chat=AAAA"),
      await ahead("/open", cookie),
    ]).toEqual([null, null, null]);
    const page = readFileSync(join(import.meta.dir, "../dashboard/user-web/chat.html"), "utf8");
    expect(page).not.toContain("/api/");
  });

  test("a made-up cookie is no sign-in", async () => {
    expect((await site.ask("/api/start", { cookie: "__Host-chat=AAAA" })).status).toBe(401);
  });

  test("another site cannot read or write, even with the cookie", async () => {
    const { cookie } = site.world.signIn(OPERATOR);
    const from = (headers: Record<string, string | null>, json?: unknown) =>
      site.ask(json ? "/api/messages" : "/api/start", { cookie, headers, json });
    const message = { id: "message-0001", text: "hi", files: [] };
    expect((await from({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await from({ "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await from({ origin: "https://evil.example" }, message)).status).toBe(403);
    expect((await from({ origin: "null" }, message)).status).toBe(403);
    expect((await from({ origin: null }, message)).status).toBe(403);
    expect((await from({ "sec-fetch-site": "none" }, message)).status).toBe(403);
    expect(site.daemon.submitted).toEqual([]);
    expect((await from({}, message)).status).toBe(200);
    expect(site.daemon.submitted).toHaveLength(1);
  });

  test("it answers only at its own name, and only over https", async () => {
    expect((await site.ask("/", { headers: { host: "127.0.0.1:4750" } })).status).toBe(404);
    const plain = await site.ask("/open", { headers: { "cf-visitor": '{"scheme":"http"}' } });
    expect(plain.status).toBe(308);
    expect(plain.headers.get("location")).toBe(`${ORIGIN}/open`);
  });

  test("every answer carries the page's protections", async () => {
    for (const path of ["/", "/api/start", "/nothing-here", "/robots.txt"]) {
      const { headers } = await site.ask(path);
      const policy = headers.get("content-security-policy") ?? "";
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("script-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy.split(";").find((d) => d.includes("script-src"))).not.toContain("unsafe");
      expect(headers.get("cache-control")).toBe(
        path === "/" ? "no-store, no-transform" : "no-store",
      );
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("strict-transport-security")).toContain("max-age");
    }
  });
});

describe("signing in", () => {
  const invite = () => site.world.deps.access.invite(keyOf(OPERATOR));
  const open = (json: unknown, headers = {}) => site.ask("/api/open", { json, headers });
  const cookieOf = (res: Response) => res.headers.get("set-cookie") ?? "";

  test("a link works once, sets a cookie no script can read, and tells their phone", async () => {
    const { ticket } = invite();
    const userAgent = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/143.0 Safari/537.36";
    const res = await open({ ticket }, { "user-agent": userAgent });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    for (const part of ["__Host-chat=", "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) {
      expect(cookie).toContain(part);
    }
    expect(cookie).not.toContain("Domain");
    expect((await site.ask("/api/start", { cookie: cookie.split(";")[0] })).status).toBe(200);
    expect(site.daemon.announced).toEqual([
      { sessionKey: keyOf(OPERATOR), label: "Chrome on Mac" },
    ]);
    expect((await open({ ticket })).status).toBe(403);
  });

  test("opening the address alone uses nothing up", async () => {
    const { ticket } = invite();
    await site.ask("/open");
    expect((await open({ ticket })).status).toBe(200);
  });

  test("a code works typed any way, and expires", async () => {
    expect((await open({ code: invite().code.toLowerCase().replaceAll("-", " ") })).status).toBe(
      200,
    );
    const [nearly, late] = [invite(), invite()];
    now += 24 * 3_600_000 - 60_000;
    expect((await open({ code: nearly.code })).status).toBe(200);
    now += 2 * 60_000;
    expect((await open({ code: late.code })).status).toBe(403);
  });

  test("guessing codes is cut off", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await open({ code: "222-222-222" })).status);
    expect(statuses.slice(0, 12).every((s) => s === 403)).toBe(true);
    expect(statuses.slice(12)).toEqual([429, 429]);
  });

  test("guessing from many places does not stop a link from working", async () => {
    for (let i = 0; i < 400; i++) {
      await open({ ticket: "x" }, { "cf-connecting-ip": `192.0.2.${i % 200}` });
    }
    const { ticket } = invite();
    expect((await open({ ticket }, { "cf-connecting-ip": "198.51.100.1" })).status).toBe(200);
  });

  test("a real link opens from a line that has used up its guesses, and costs it none", async () => {
    const line = { "cf-connecting-ip": "192.0.2.9" };
    for (let i = 0; i < 20; i++) await open({ code: "222-222-222" }, line);
    expect((await open({ code: invite().code }, line)).status).toBe(429);
    const { ticket } = invite();
    const asked = await site.ask("/api/invited", { json: { ticket }, headers: line });
    expect(asked.status).toBe(200);
    expect((await open({ ticket }, line)).status).toBe(200);

    // Thirty people behind one address, each with a code of their own.
    const office = { "cf-connecting-ip": "192.0.2.10" };
    for (let i = 0; i < 30; i++) {
      expect((await open({ code: invite().code }, office)).status).toBe(200);
    }
  });

  test("a customer with thousands of lines has one share of guesses for them all", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) {
      const headers = { "cf-connecting-ip": `2001:db8:7:${i.toString(16)}::1` };
      statuses.push((await open({ code: "222-222-222" }, headers)).status);
    }
    expect(statuses.filter((s) => s === 403)).toHaveLength(60);
    expect(statuses.slice(60).every((s) => s === 429)).toBe(true);
    const next = { "cf-connecting-ip": "2001:db8:8::1" };
    expect((await open({ code: invite().code }, next)).status).toBe(200);
  });

  test("one line's many IPv6 addresses count as one caller", async () => {
    const from = async (address: string) =>
      (await open({ code: "222-222-222" }, { "cf-connecting-ip": address })).status;
    for (let i = 1; i <= 12; i++) expect(await from(`2001:db8:1:2::${i}`)).toBe(403);
    expect(await from("2001:0DB8:1:2:aaaa:bbbb:cccc:dddd")).toBe(429);
    expect(await from("2001:db8:1:3::1")).toBe(403);
    const named = (address: string) => callerOf({ req: { header: () => address } } as never);
    expect(named("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(named("::1")).toBe("0:0:0:0::/64");
    expect(named("192.0.2.7")).toBe("192.0.2.7");
  });

  test("a large body is refused before it is read", async () => {
    const big = { ticket: "x".repeat(5_000) };
    expect((await open(big)).status).toBe(413);
    expect((await site.ask("/api/invited", { json: big })).status).toBe(413);
    const { cookie } = site.world.signIn(OPERATOR);
    const huge = { text: "x".repeat(600_000) };
    for (const path of ["/api/topics/x", "/api/messages", "/api/sign-out"]) {
      expect([path, (await site.ask(path, { cookie, json: huge })).status]).toEqual([path, 413]);
    }
  });

  test("the page can say whose conversation a link opens, without using it up", async () => {
    const { ticket, code } = invite();
    const ask = (json: unknown) => site.ask("/api/invited", { json });
    const told = await ask({ ticket });
    expect(await told.json()).toEqual({ hint: "the number ending in 0001" });
    expect((await ask({ ticket: "nothing" })).status).toBe(403);
    // Asking about a code would be a way to try codes without using them up.
    expect((await ask({ code })).status).toBe(403);
    expect((await open({ ticket })).status).toBe(200);
    expect((await ask({ ticket })).status).toBe(403);
    // Whole: what is left out of an address is where a similar one can differ.
    expect(hinted("sam.reyes@example.com")).toBe("sam.reyes@example.com");
  });

  test("a link to someone else's conversation does not move a signed-in browser", async () => {
    const robin = site.world.signIn(OPERATOR);
    const theirs = site.world.deps.access.invite(keyOf(PEOPLE.friend.handle));
    const asRobin = { cookie: robin.cookie };
    const refused = await site.ask("/api/open", { json: { ticket: theirs.ticket }, ...asRobin });
    expect(refused.status).toBe(409);
    expect(refused.headers.get("set-cookie")).toBeNull();
    expect((await site.ask("/api/start", asRobin)).status).toBe(200);
    expect((await open({ ticket: theirs.ticket })).status).toBe(200);
    // Their own link again is a fresh sign-in, as ever.
    const again = await site.ask("/api/open", { json: { ticket: invite().ticket }, ...asRobin });
    expect(again.status).toBe(200);
  });

  test("signing out ends it here, elsewhere, or everywhere", async () => {
    const [a, b, c] = [1, 2, 3].map(() => site.world.signIn(OPERATOR)) as [
      ReturnType<ChatSite["world"]["signIn"]>,
      ReturnType<ChatSite["world"]["signIn"]>,
      ReturnType<ChatSite["world"]["signIn"]>,
    ];
    const status = async (who: { cookie: string }) =>
      (await site.ask("/api/start", { cookie: who.cookie })).status;
    await site.ask("/api/sign-out", { cookie: a.cookie, json: { id: b.deviceId } });
    expect([await status(a), await status(b), await status(c)]).toEqual([200, 401, 200]);
    const out = await site.ask("/api/sign-out", { cookie: a.cookie, json: {} });
    expect(out.headers.get("clear-site-data")).toContain("cache");
    expect([await status(a), await status(c)]).toEqual([401, 200]);
    const d = site.world.signIn(OPERATOR);
    await site.ask("/api/sign-out", { cookie: d.cookie, json: { all: true } });
    expect([await status(c), await status(d)]).toEqual([401, 401]);
  });

  test("one person cannot end another's sign-in", async () => {
    const sam = site.world.signIn(PEOPLE.friend.handle);
    const robin = site.world.signIn(OPERATOR);
    await site.ask("/api/sign-out", { cookie: sam.cookie, json: { id: robin.deviceId } });
    expect((await site.ask("/api/start", { cookie: robin.cookie })).status).toBe(200);
  });

  test("off the allowlist means out at once, and an unused link stops working", async () => {
    const { cookie } = site.world.signIn(PEOPLE.friend.handle);
    const { ticket } = site.world.deps.access.invite(keyOf(PEOPLE.friend.handle));
    const { dm } = site.world.deps.config.allowlist;
    site.world.deps.config.allowlist.dm = [OPERATOR];
    expect((await site.ask("/api/start", { cookie })).status).toBe(401);
    expect((await open({ ticket })).status).toBe(403);
    // Back on it later, the old browsers stay out.
    site.world.deps.config.allowlist.dm = dm;
    expect((await site.ask("/api/start", { cookie })).status).toBe(401);
  });

  test("the allowlist is the file's as it is now, or the last that could be read", () => {
    const { config } = site.world.deps;
    const without = { ...config, allowlist: { ...config.allowlist, dm: [OPERATOR] } };
    let file: () => typeof config = () => config;
    const refuses = admission(config, websiteRefusal, () => file());
    const friend = keyOf(PEOPLE.friend.handle);
    expect(refuses(friend)).toBeNull();
    file = () => without;
    expect(refuses(friend)).toBe("person");
    file = () => {
      throw new Error("half written");
    };
    expect([refuses(friend), refuses(keyOf(OPERATOR))]).toEqual(["person", null]);
  });
});

describe("who is signed out, and who is only refused", () => {
  const status = async (cookie: string) => (await site.ask("/api/start", { cookie })).status;

  test("a blocked person is refused whatever else lets them in, and has their sign-in back after", async () => {
    const { cookie } = site.world.signIn(PEOPLE.friend.handle);
    blockForTest({ blocked: [PEOPLE.friend.handle] });
    expect(await status(cookie)).toBe(401);
    blockForTest(null);
    expect(await status(cookie)).toBe(200);
  });

  test("while the site is off, or its config cannot be read, nobody loses their sign-in", async () => {
    const { cookie } = site.world.signIn(OPERATOR);
    const { webchat } = site.world.deps.config;
    webchat.enabled = false;
    expect(await status(cookie)).toBe(401);
    webchat.enabled = true;
    expect(await status(cookie)).toBe(200);
  });

  test("a lockdown closes the site to everybody, and nothing from before it works after", async () => {
    const { deps } = site.world;
    const robin = site.world.signIn(OPERATOR);
    const sam = site.world.signIn(PEOPLE.friend.handle);
    const { ticket } = deps.access.invite(keyOf(OPERATOR));
    const lockdown = { dataDir: deps.dataDir, repoRoot: site.world.dir, shell: noShell };
    const live = await site.live("/api/live", robin.cookie);

    const on = await lockdownOn(lockdown, "a test");
    expect(on.did).toContain("the website is closed, browsers signed out: 2");
    await live.ended();
    expect(await status(robin.cookie)).toBe(401);
    expect((await site.ask("/api/invited", { json: { ticket } })).status).toBe(403);
    expect((await site.ask("/api/open", { json: { ticket } })).status).toBe(403);
    expect(mayUseWebsite(deps.config, keyOf(OPERATOR))).toBe(false);

    // One that was just getting in as the flag was set.
    const late = site.world.signIn(OPERATOR);
    const off = await lockdownOff(lockdown, "a test");
    expect(off.did).toContain("the website is open again, with a new link for each browser");
    for (const { cookie } of [robin, sam, late]) expect(await status(cookie)).toBe(401);
    const again = deps.access.invite(keyOf(OPERATOR));
    expect((await site.ask("/api/open", { json: { ticket: again.ticket } })).status).toBe(200);
  });

  test("a lockdown says nothing of a website there is not", async () => {
    const dataDir = join(site.world.dir, "elsewhere");
    const on = await lockdownOn({ dataDir, repoRoot: site.world.dir, shell: noShell }, "a test");
    expect(on.changed).toBe(true);
    expect(on.did.join(" ")).not.toContain("website");
    expect(existsSync(webChatDbPath(dataDir))).toBe(false);
  });
});

describe("the site's address", () => {
  const at = (origin: string, over = {}) =>
    siteOrigin(
      ConfigSchema.parse({
        self: { handles: [] },
        allowlist: { dm: [] },
        identity: {},
        webchat: { enabled: true, origin },
        ...over,
      }),
    );

  test("is https, and never a host that serves the pages he builds", () => {
    expect(at("https://chat.example.com/")).toBe("https://chat.example.com");
    expect(at("http://chat.example.com")).toBeNull();
    expect(at("")).toBeNull();
    const shared = "https://pages.example.com";
    expect(at(shared, { dashboard: { external_url: `${shared}/` } })).toBeNull();
    expect(at(shared, { shelf: { origin: shared } })).toBeNull();
  });
});

test("a browser is named the way a person would", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  expect(browserLabel(`${mac} AppleWebKit/605 Version/19 Safari/605`)).toBe("Safari on Mac");
  expect(browserLabel("Mozilla/5.0 (Windows NT 10.0) Chrome/143 Safari/537 Edg/143")).toBe(
    "Edge on Windows",
  );
  expect(browserLabel("Mozilla/5.0 (iPhone; CPU like Mac OS X) Version/19 Safari/604")).toBe(
    "Safari on iPhone",
  );
  expect(browserLabel("")).toBe("A browser");
});
