/**
 * The link to follow a job by: when Edmund is given one, what it shows whoever
 * holds it, and that it stops coming when nobody opens it.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRead } from "../dashboard/server/chat/types.ts";
import { DEFAULT_MAX_RUNNING } from "../src/agents/capacity.ts";
import { drawJobCard } from "../src/agents/job-card.ts";
import { JobLinks } from "../src/agents/job-links.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { callTool } from "../src/mcp/server.ts";
import { jobTools } from "../src/mcp/tools/jobs.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { Chrome } from "../src/util/chrome.ts";
import type { JobPicture } from "../src/webchat/wire.ts";
import { ChatSite, ORIGIN } from "./helpers/chat-site.ts";
import { GROUP_KEY as GROUP, PEOPLE, keyOf } from "./helpers/chat-world.ts";

const root = mkdtempSync(join(tmpdir(), "job-links-"));
// Should a guard here break, what starts is this and never the real CLI.
mkdirSync(join(root, "bin"));
writeFileSync(join(root, "bin", "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const realPath = process.env.PATH;
process.env.PATH = `${join(root, "bin")}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
});

const ROBIN = keyOf(PEOPLE.operator.handle);
const SAM = keyOf(PEOPLE.friend.handle);

let site: ChatSite;
let jobs: JobStore;
let links: JobLinks;
let drawn: JobPicture[];
beforeEach(() => {
  site = new ChatSite();
  const { agents, distDir } = site.world.deps;
  writeFileSync(
    join(distDir, "chat.html"),
    "<!doctype html><html><head><title>Edmund</title></head><body></body></html>",
  );
  jobs = new JobStore(agents);
  links = new JobLinks(jobs);
  drawn = [];
  // Every place taken: what a tool starts here waits, and nothing runs.
  for (let i = 0; i < DEFAULT_MAX_RUNNING; i++) {
    const path = join(site.world.dir, `busy-${i}`);
    const busy = agents.create(
      { parentSessionKey: "imessage:dm:+15550109999", task: "t" },
      { sandboxPath: path, resultPath: path, logPath: path },
    );
    agents.claimRunning(busy.id, 0);
  }
  turnOf(PEOPLE.operator.handle);
});
afterEach(() => site.close());

/** Whose message started the turn; null for one nobody's did. */
function turnOf(sender: string | null, sessionKey = ROBIN) {
  const state = new StateStore(site.world.dataDir);
  state.setTurnDepth(sessionKey, 0, sender);
  state.close();
}

function tools(sessionKey = ROBIN, over: Partial<ToolContext> = {}) {
  const { config, dataDir, bgJobs } = site.world.deps;
  const sandboxPath = join(site.world.dir, "sandbox", "chat");
  mkdirSync(sandboxPath, { recursive: true });
  const ctx = { sessionKey, config, dataDir, bgJobs, sandboxPath, ...over } as ToolContext;
  const draw = async (picture: JobPicture) => {
    drawn.push(picture);
    return Buffer.from("a picture");
  };
  return new Map(jobTools(ctx, undefined, draw).map((t) => [t.name, t]));
}
async function call(name: string, args: object, sessionKey = ROBIN, over = {}) {
  const res = await callTool(tools(sessionKey, over), name, args as Record<string, unknown>);
  return { ok: res.isError !== true, text: (res.content[0] as { text: string }).text };
}

const brief = "Hour by hour for Saturday at the house, and the longest dry stretch.";
const helper = (name: string, more: object = {}) => ({
  name,
  role: "does its part of it",
  brief,
  ...more,
});
const follow = {
  card_title: "Saturday's roof",
  card_line: "When to work and what to buy",
};
const roof = (over: object = {}) => ({
  title: "Sam's surprise roof",
  they_get: "Everything for Saturday",
  helpers: [helper("Forecast"), helper("Prices")],
  follow,
  ...over,
});
const linkIn = (text: string) => /https:\/\/\S+\/job\/[a-z0-9]+/.exec(text)?.[0];
const newest = () => jobs.list({ limit: 1 })[0]!;

describe("Edmund is given a link", () => {
  test("for a job that will take a while, with its picture ready", async () => {
    const { text } = await call("start_job", roof());
    const { id } = newest();
    expect(linkIn(text)).toBe(`${ORIGIN}/job/${id}`);
    // Long and random: whoever guesses one sees its title.
    expect(id).toMatch(/^[a-z0-9]{20,}$/);
    expect(links.of(id)).toMatchObject({ title: "Saturday's roof", openedAt: null });
    expect(Buffer.from(links.picture(id)!).toString()).toBe("a picture");
  });

  test("for the smallest one, and for one he gave no words for, in words that give nothing away", async () => {
    const bare = roof({ follow: undefined, helpers: [helper("Forecast")] });
    expect(linkIn((await call("start_job", bare)).text)).toBeDefined();
    const { title, about } = links.of(newest().id)!;
    expect([title, about].join(" ")).not.toMatch(/Sam|surprise|roof|Saturday/i);
  });

  test("once: not for helpers added to it", async () => {
    await call("start_job", roof());
    const more = { job: newest().id, helpers: [helper("Plan")], follow };
    expect(linkIn((await call("start_job", more)).text)).toBeUndefined();
  });

  test("in a turn nobody's message started, only while they are there", async () => {
    turnOf(null);
    /** They last wrote so long ago; the job is begun by a schedule, or by news of another. */
    const wrote = (minutesAgo: number) => {
      const state = new StateStore(site.world.dataDir);
      state.upsertSession({
        sessionKey: ROBIN as SessionKey,
        claudeSessionId: "s",
        chatGuid: "any;-;robin",
        isGroup: false,
        lastInboundMs: Date.now() - minutesAgo * 60_000,
        lastOutboundMs: 0,
      });
      state.close();
    };
    const never = (await call("start_job", roof())).text;
    expect(never).toContain("No link this time");
    expect(linkIn(never)).toBeUndefined();
    wrote(90);
    expect(linkIn((await call("start_job", roof())).text)).toBeUndefined();
    wrote(20);
    expect(linkIn((await call("start_job", roof())).text)).toBeDefined();
  });

  test("never while they are on the website, where the job shows by itself", async () => {
    const { store } = site.world.deps;
    const task = "11111111-1111-4111-8111-111111111111";
    const inTask = await call("start_job", roof(), ROBIN, { task });
    expect(linkIn(inTask.text)).toBeUndefined();
    store.openTurn(ROBIN, "any;-;robin");
    expect(linkIn((await call("start_job", roof())).text)).toBeUndefined();
    store.closeTurn(ROBIN);
    expect(linkIn((await call("start_job", roof())).text)).toBeDefined();
  });

  test("in a group, for everybody in it, and the page of all its tasks when they ask", async () => {
    turnOf(PEOPLE.friend.handle, GROUP);
    const { text } = await call("start_job", roof(), GROUP);
    expect(linkIn(text)).toBe(`${ORIGIN}/job/${newest().id}`);
    expect(text).toContain("opens for anyone in the group");
    expect(text).not.toMatch(/signs them in|a code/);
    const all = await call("job_links", { wanted: true }, GROUP);
    expect(all.text).toStartWith(`${ORIGIN}/group\n`);
    // To one person the same words are only that they want links.
    expect((await call("job_links", { wanted: true })).text).not.toContain("http");
  });

  test("in a group that wants none, and then the ones it has open nothing", async () => {
    turnOf(PEOPLE.friend.handle, GROUP);
    const { access } = site.world.deps;
    const key = access.groupKey(GROUP);
    const { cookie } = site.world.signIn(PEOPLE.friend.handle);
    expect(access.groupOf(key)).toBe(GROUP);
    const said = await call("job_links", { wanted: false }, GROUP);
    expect(said.text).toContain("no longer open");
    expect(access.groupOf(key)).toBeNull();
    expect(linkIn((await call("start_job", roof(), GROUP)).text)).toBeUndefined();
    // Nobody in it is signed out of their own conversation by that, there or in a direct message.
    await call("job_links", { wanted: false }, keyOf(PEOPLE.friend.handle));
    expect((await site.ask("/api/start", { cookie })).status).toBe(200);
  });

  test("never where the website is off, or off for groups: nothing there speaks of links", async () => {
    turnOf(PEOPLE.operator.handle, GROUP);
    const { config } = site.world.deps;
    const without = (over: object) => ({
      config: { ...config, webchat: { ...config.webchat, ...over } },
    });
    expect(tools(GROUP).has("job_links")).toBe(true);
    const none = [
      tools(GROUP, without({ groups: false })),
      tools("imessage:group:any;+;stranger"),
      tools("sms:group:CH01"),
      tools(ROBIN, without({ enabled: false })),
    ];
    for (const own of none) {
      expect(own.has("job_links")).toBe(false);
      expect(JSON.stringify(own.get("start_job")!.inputSchema.safeParse(roof()))).not.toContain(
        "card_title",
      );
    }
    expect(tools().has("job_links")).toBe(true);
  });

  test("until three in a row were not opened, and again once they look at a job", async () => {
    const { cookie } = site.world.signIn(PEOPLE.operator.handle);
    const given = async () => linkIn((await call("start_job", roof())).text) !== undefined;
    expect([await given(), await given()]).toEqual([true, true]);
    // Opened: what came before it no longer counts.
    await site.json<JobRead>(`/api/jobs/${newest().id}`, cookie);
    expect(links.of(newest().id)!.openedAt).not.toBeNull();
    await Bun.sleep(2);
    expect([await given(), await given(), await given(), await given()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    // The page asks again by itself while it is open. That is not them looking.
    await site.json<JobRead>(`/api/jobs/${newest().id}?seen=abc`, cookie);
    expect(await given()).toBe(false);
    await site.json<JobRead>(`/api/jobs/${newest().id}`, cookie);
    await Bun.sleep(2);
    expect(await given()).toBe(true);
  });

  test("never again once they said no, whatever they open, until they ask", async () => {
    const { cookie } = site.world.signIn(PEOPLE.operator.handle);
    await call("start_job", roof());
    expect((await call("job_links", { wanted: false })).ok).toBe(true);
    await site.json<JobRead>(`/api/jobs/${newest().id}`, cookie);
    expect(linkIn((await call("start_job", roof())).text)).toBeUndefined();
    // Nobody else said so.
    turnOf(PEOPLE.friend.handle, SAM);
    expect(linkIn((await call("start_job", roof(), SAM)).text)).toBeDefined();
    await call("job_links", { wanted: true });
    expect(linkIn((await call("start_job", roof())).text)).toBeDefined();
  });

  test("when they ask, for a job that has none, and only one of their own", async () => {
    turnOf(null);
    await call("start_job", roof());
    const { id } = newest();
    expect(links.of(id)).toBeNull();
    expect(await call("job_links", { wanted: true, job: id })).toMatchObject({ ok: false });
    const asked = await call("job_links", { wanted: true, job: id, card_title: "The roof" });
    expect(linkIn(asked.text)).toBe(`${ORIGIN}/job/${id}`);
    turnOf(PEOPLE.friend.handle, SAM);
    const theirs = { wanted: true, job: id, card_title: "The roof" };
    expect(await call("job_links", theirs, SAM)).toMatchObject({ ok: false });
  });

  test("and is told it signs them in, so that he sends no second link or code", async () => {
    const started = (await call("start_job", roof())).text;
    const asked = await call("job_links", { wanted: true, job: newest().id });
    for (const text of [started, asked.text]) {
      expect(text).toContain("signs them in by itself");
      // The plain address: what signs them in is added on its way out (signed-links.ts).
      expect(text).not.toContain("#");
    }
  });
});

describe("the picture", () => {
  test("is drawn from its own title and how the team stands, and from nothing else", async () => {
    const plan = helper("Plan", { starts_when: { when: "finishes", who: "Forecast" } });
    const check = helper("Check", { starts_when: { when: "all_done" } });
    await call("start_job", roof({ helpers: [helper("Forecast"), plan, check] }));
    expect(drawn).toEqual([
      {
        title: "Saturday's roof",
        team: [
          { id: "0", letter: "F", startsWhen: null, startsAfter: null },
          { id: "1", letter: "P", startsWhen: "finishes", startsAfter: "0" },
          { id: "2", letter: "C", startsWhen: "all_done", startsAfter: null },
        ],
      },
    ]);
  });

  test("never holds a number, an email address or a link: the job does not start", async () => {
    for (const card_title of ["Call +1 (555) 010-0001", "sam@example.com", "https://a.example"]) {
      const r = await call("start_job", roof({ follow: { ...follow, card_title } }));
      expect(r.ok).toBe(false);
    }
    const card_line = "What 555 010 0001 costs";
    expect((await call("start_job", roof({ follow: { ...follow, card_line } }))).ok).toBe(false);
    expect(jobs.list()).toEqual([]);
  });

  test.if(Chrome.available())(
    "is a JPEG of the size apps ask for",
    async () => {
      const dist = mkdtempSync(join(root, "dist-"));
      writeFileSync(join(dist, "card.html"), '<!doctype html><p class="card-team">x</p>');
      const jpeg = (await drawJobCard({ title: "x", team: [] }, dist))!;
      const { width, height } = await (await import("sharp")).default(jpeg).metadata();
      expect([width, height]).toEqual([1200, 630]);
      // A page that drew nothing is no picture, and nor is a site that is not built.
      writeFileSync(join(dist, "card.html"), "<!doctype html>");
      expect(await drawJobCard({ title: "x", team: [] }, dist)).toBeNull();
      expect(await drawJobCard({ title: "x", team: [] }, join(root, "none"))).toBeNull();
      // Two starts of Chrome: 5.2 s on a busy CI machine (2026-12-30).
    },
    30_000,
  );
});

describe("the link, to whoever holds it", () => {
  const page = async (path: string) => (await site.ask(path)).text();
  const tagOf = (html: string, key: string) =>
    new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(html)?.[1];

  const linked = (words = { title: "Saturday's roof", about: "When to work" }, key = ROBIN) => {
    const job = jobs.create({ sessionKey: key, title: "Sam's surprise", outcome: "A party" });
    links.give(job, words);
    return job;
  };

  test("has the title, the line and the picture made for it, and nothing else of the job", async () => {
    const { id } = linked();
    links.setPicture(id, Buffer.from("a picture"));
    const html = await page(`/job/${id}`);
    expect(tagOf(html, "og:title")).toBe("Saturday's roof");
    expect(tagOf(html, "og:description")).toBe("When to work");
    expect(tagOf(html, "og:url")).toBe(`${ORIGIN}/job/${id}`);
    expect(html).not.toContain("surprise");
    expect(html).not.toContain("party");
    const image = await site.ask(new URL(tagOf(html, "og:image")!).pathname);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
    expect(image.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(await image.text()).toBe("a picture");
    // The job itself is asked for signed in.
    expect((await site.ask(`/api/jobs/${id}`)).status).toBe(401);
  });

  test("has the site's own picture while there is none", async () => {
    const { id } = linked();
    const html = await page(`/job/${id}`);
    expect(tagOf(html, "og:title")).toBe("Saturday's roof");
    expect(tagOf(html, "og:image")).toBe(`${ORIGIN}/brand/card.jpg`);
    expect((await site.ask(`/job/${id}/card.jpg`)).status).toBe(404);
  });

  test("looks like the site itself for a job that is not there, has no link, or is closed to them", async () => {
    const unknown = await page("/job/nosuchjob");
    expect(tagOf(unknown, "og:title")).toBe("Edmund");
    expect(unknown).not.toContain("nosuchjob");
    const unlinked = jobs.create({ sessionKey: ROBIN, title: "Sam's surprise" });
    expect(await page(`/job/${unlinked.id}`)).toBe(unknown);
    const theirs = linked(undefined, keyOf(PEOPLE.stranger.handle));
    links.setPicture(theirs.id, Buffer.from("a picture"));
    expect(await page(`/job/${theirs.id}`)).toBe(unknown);
    expect((await site.ask(`/job/${theirs.id}/card.jpg`)).status).toBe(404);
  });

  test("cannot put anything into the page", async () => {
    const { id } = linked({ title: '"><script>alert(1)</script>', about: "a & b" });
    const html = await page(`/job/${id}`);
    expect(html).not.toContain("<script>alert");
    expect(tagOf(html, "og:description")).toBe("a &amp; b");
  });

  test("is gone with the conversation it was in", () => {
    const { id } = linked();
    links.setPicture(id, Buffer.from("a picture"));
    links.wants(ROBIN, false);
    site.world.deps.agents.erase(ROBIN);
    expect([links.of(id), links.picture(id), links.whyNot(ROBIN)]).toEqual([null, null, null]);
  });
});
