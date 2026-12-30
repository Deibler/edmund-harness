/**
 * The page of a group: whoever has its link sees what Edmund is doing for the
 * group and can change nothing, and the key in it opens no conversation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentPage, GroupRead, JobRead } from "../dashboard/server/chat/types.ts";
import { ofGroup } from "../dashboard/user-web/src/chat/state/address.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { JobLinks } from "../src/agents/job-links.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { agentRecorder } from "../src/agents/record.ts";
import type { Agent } from "../src/agents/types.ts";
import { groupKeyFor } from "../src/sessions/key.ts";
import { signEverybodyOut } from "../src/webchat/access.ts";
import { groupRefusal, websiteRefusal } from "../src/webchat/admission.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { GROUP, PEOPLE, keyOf } from "./helpers/chat-world.ts";

const DAY = 24 * 60 * 60_000;
const ROBIN = keyOf(PEOPLE.operator.handle);
/** Written by a helper or for one. None of it is for a group. */
const PRIVATE = ["the gate code", "a quiet lender", "whose birthday it is", "still unchecked"];

let clock: number;
let site: ChatSite;
let jobs: JobStore;
let group: string;
let key: string;
beforeEach(() => {
  clock = Date.now();
  site = new ChatSite({ now: () => clock });
  group = site.world.group();
  jobs = new JobStore(site.world.deps.agents);
  key = site.world.deps.access.groupKey(group);
});
afterEach(() => site.close());

const look = (path: string, by = key, more: object = {}) =>
  site.ask(`/api/group${path}`, { headers: { authorization: `Bearer ${by}` }, ...more });
const seen = async <T>(path: string, by = key) => (await (await look(path, by)).json()) as T;

/** A job with one helper that has said and handed in things nobody but the operator reads. */
function jobFor(sessionKey: string, title: string): { id: string; helper: Agent } {
  const job = jobs.create({ sessionKey, title, outcome: "Three to choose from" });
  const folder = site.world.sandboxFile(PEOPLE.operator.handle, `agents/${job.id}/note.md`, "x");
  const at = join(folder, "..");
  const helper = jobs.agents.create(
    {
      parentSessionKey: sessionKey,
      teamId: job.id,
      name: "Cabins",
      title,
      role: PRIVATE[1]!,
      task: `Find three cabins. Use ${PRIVATE[0]}.`,
    },
    { sandboxPath: at, resultPath: join(at, "result.md"), logPath: join(at, "run.log") },
  );
  writeFileSync(join(at, "result.md"), PRIVATE[2]!);
  jobs.agents.claimRunning(helper.id, 0);
  jobs.agents.setStatusLine(helper.id, PRIVATE[1]!);
  const said = { type: "text", text: PRIVATE[2]! };
  const used = { type: "tool_use", id: "t1", name: "web_search", input: { query: PRIVATE[0] } };
  agentRecorder(at, () => clock).observe({
    type: "assistant",
    message: { role: "assistant", content: [said, used] },
  } as never);
  const now = () => jobs.agents.get(helper.id)!;
  postAsHelper(jobs, now(), { kind: "update", body: { text: PRIVATE[2]! } });
  postAsHelper(jobs, now(), {
    kind: "done",
    body: { result: PRIVATE[2]!, files: [folder], unchecked: PRIVATE[3]! },
  });
  return { id: job.id, helper: now() };
}

describe("whoever has the link", () => {
  test("sees what is being done for the group, by its name, and nothing of anybody's own", async () => {
    const ours = jobFor(group, "A cabin for the weekend");
    jobFor(ROBIN, "Robin's own errand");
    const { page, tag } = await seen<GroupRead>("/work");
    expect(page?.name).toBe(GROUP.name);
    expect(page?.work.map((w) => [w.id, w.title])).toEqual([
      [ours.helper.id, "A cabin for the weekend"],
    ]);
    expect(Object.keys(page!.doing)).toEqual([ours.helper.id]);
    // Asked again with nothing new, it is told only that.
    expect(await seen<GroupRead>(`/work?seen=${tag}`)).toEqual({ tag, page: null });
  });

  test("sees who is on a job and what kind of step it is at, and no word of theirs", async () => {
    const { id, helper } = jobFor(group, "A cabin for the weekend");
    const { job } = await seen<JobRead>(`/jobs/${id}`);
    expect(job).toMatchObject({ full: false, results: [], title: "A cabin for the weekend" });
    expect(job?.helpers.map((h) => [h.name, h.role, h.state])).toEqual([
      ["Cabins", null, "working"],
    ]);
    const agent = await seen<AgentPage>(`/agents/${helper.id}`);
    expect(agent).toMatchObject({ job: id, asked: null, result: null, messages: [] });
    const { entries } = await seen<{ entries: object[] }>(`/agents/${helper.id}/record`);
    expect(entries).toHaveLength(1);
    const all = JSON.stringify([job, agent, entries, await seen("/work")]);
    expect(PRIVATE.filter((words) => all.includes(words))).toEqual([]);
    // They are there to be read: the operator's own job of the same kind shows them.
    const own = jobFor(ROBIN, "Robin's own errand");
    const { cookie } = site.world.signIn(PEOPLE.operator.handle);
    const his = JSON.stringify(await site.json(`/api/jobs/${own.id}`, cookie));
    expect(his).toContain(PRIVATE[2]!);
  });

  test("finds no job, helper or record of anybody else's", async () => {
    const own = jobFor(ROBIN, "Robin's own errand");
    const { agents } = site.world.deps;
    const other = jobFor(groupKeyFor("any;+;other"), "Another group's");
    for (const { id, helper } of [own, other]) {
      expect(agents.get(helper.id)).not.toBeNull();
      for (const path of [`/jobs/${id}`, `/agents/${helper.id}`, `/agents/${helper.id}/record`]) {
        expect([path, (await look(path)).status]).toEqual([path, 404]);
      }
    }
  });

  test("can look for a week, any number of times, and then not", async () => {
    clock += 7 * DAY - 1_000;
    for (let i = 0; i < 3; i++) expect((await look("/work")).status).toBe(200);
    clock += 2_000;
    expect((await look("/work")).status).toBe(401);
  });

  test("can change nothing: there is no such address", async () => {
    const { id, helper } = jobFor(group, "A cabin for the weekend");
    const tries: Array<[string, string]> = [
      ["POST", `/jobs/${id}/stop`],
      ["POST", `/jobs/${id}/posts`],
      ["POST", "/messages"],
      ["DELETE", `/jobs/${id}`],
      ["GET", "/start"],
      ["GET", "/live"],
      ["GET", "/messages"],
    ];
    for (const [method, path] of tries) {
      const res = await look(path, key, method === "GET" ? {} : { method, json: {} });
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect(jobs.agents.get(helper.id)?.status).toBe("running");
    expect(jobs.get(id)?.endedAt).toBeNull();
  });
});

describe("the key of a group", () => {
  /** Everything the site answers a signed-in browser, from the routes themselves. */
  const own = ["own", "conversation", "task", "job", "side", "file"].flatMap((name) => {
    const path = join(import.meta.dir, `../dashboard/server/chat/${name}-routes.ts`);
    const found = readFileSync(path, "utf8").matchAll(/app\.(get|post|put|delete)\(\s*"([^"]+)"/g);
    const base = name === "file" ? "/files" : "/api";
    return [...found].map(([, method, at]) => ({
      method: method!.toUpperCase(),
      path: `${base}${at!.replace(/:\w+(\{[^}]*\})?/g, "x")}`,
    }));
  });

  test("opens nothing a signed-in browser may ask, however it is given", async () => {
    expect(own.length).toBeGreaterThan(20);
    for (const { method, path } of own) {
      for (const headers of [
        { authorization: `Bearer ${key}` },
        { cookie: `__Host-chat=${key}` },
      ]) {
        const json = method === "GET" ? undefined : {};
        const { status } = await site.ask(path, { method, json, headers });
        expect([method, path, status]).toEqual([method, path, 401]);
      }
    }
    const { access } = site.world.deps;
    expect(access.redeem({ ticket: key })).toBeNull();
    expect(access.redeem({ code: key })).toBeNull();
  });

  test("is the only thing that opens the page", async () => {
    const { cookie } = site.world.signIn(PEOPLE.operator.handle);
    const token = cookie.split("=")[1]!;
    const { ticket } = site.world.deps.access.invite(ROBIN);
    expect((await look("/work")).status).toBe(200);
    expect((await site.ask("/api/group/work", { cookie })).status).toBe(401);
    for (const other of [token, ticket, "", `${key}x`, key.slice(1), "A".repeat(43)]) {
      expect((await look("/work", other)).status).toBe(401);
    }
    // Nor does it use up what was tried.
    expect(site.world.deps.access.redeem({ ticket })).toBe(ROBIN);
  });

  test("is not in the database", () => {
    const { access } = site.world.deps;
    // biome-ignore lint/suspicious/noExplicitAny: what is stored, which nothing else asks for.
    const rows = (access as any).db.query("SELECT * FROM group_keys").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(key);
  });

  test("ends with the group's sign-outs and with a lockdown, and no other group's does", async () => {
    const { access, dataDir, config } = site.world.deps;
    const other = groupKeyFor("any;+;other");
    config.allowlist.groups.push("any;+;other");
    const theirs = access.groupKey(other);
    access.signOut(group);
    expect((await look("/work")).status).toBe(401);
    expect((await look("/work", theirs)).status).toBe(200);
    signEverybodyOut(dataDir);
    expect((await look("/work", theirs)).status).toBe(401);
  });

  test("ends for good where he no longer answers, and comes back with the switch", async () => {
    const { config } = site.world.deps;
    config.webchat.groups = false;
    expect((await look("/work")).status).toBe(401);
    config.webchat.groups = true;
    expect((await look("/work")).status).toBe(200);
    config.allowlist.groups = ["any;+;other"];
    expect((await look("/work")).status).toBe(401);
    config.allowlist.groups = [GROUP.guid];
    expect((await look("/work")).status).toBe(401);
  });
});

describe("a group is let in to its page and nowhere else", () => {
  test("by a rule of its own", () => {
    const { config } = site.world.deps;
    expect([groupRefusal(config, group), websiteRefusal(config, group)]).toEqual([null, "person"]);
    // A person has no group's page, and a group on the SMS line or a stranger's has none.
    for (const other of [ROBIN, "sms:group:CH01", groupKeyFor("any;+;stranger"), "mirror:main"]) {
      expect([other, groupRefusal(config, other)]).toEqual([other, "person"]);
    }
    config.allowlist.groups = [];
    expect(groupRefusal(config, group)).toBe("person");
    config.security.open_group_allowlist = true;
    expect(groupRefusal(config, group)).toBeNull();
    config.webchat.enabled = false;
    expect(groupRefusal(config, group)).toBe("off");
  });

  test("and is off until it is turned on", async () => {
    const { ConfigSchema } = await import("../src/config/config.ts");
    const plain = ConfigSchema.parse({
      self: { handles: [] },
      identity: {},
      allowlist: { dm: [], groups: [GROUP.guid] },
      webchat: { enabled: true, origin: "https://chat.example.com" },
    });
    expect(groupRefusal(plain, group)).toBe("off");
  });
});

describe("the address", () => {
  const page = async (path: string) => (await site.ask(path)).text();
  beforeEach(() => {
    for (const name of ["chat", "group"]) {
      const html = `<!doctype html><html><head><title>${name}</title></head><body data-is="${name}"></body></html>`;
      writeFileSync(join(site.world.deps.distDir, `${name}.html`), html);
    }
  });

  test("of a group's job opens the group's page with the job's own title, and a person's their own", async () => {
    const ours = jobFor(group, "A cabin for the weekend");
    const his = jobFor(ROBIN, "Robin's own errand");
    const links = new JobLinks(jobs);
    links.give(jobs.get(ours.id)!, { title: "A few days away", about: "Three to choose from" });
    links.give(jobs.get(his.id)!, { title: "An errand", about: "Done by noon" });
    const html = await page(`/job/${ours.id}`);
    expect(html).toContain('data-is="group"');
    expect(html).toContain("A few days away");
    expect(await page(`/job/${his.id}`)).toContain('data-is="chat"');
    expect(await page("/group")).toContain('data-is="group"');
    // Closed to groups, it looks like any that is not there.
    site.world.deps.config.webchat.groups = false;
    const closed = await page(`/job/${ours.id}`);
    expect(closed).toContain('data-is="chat"');
    expect(closed).not.toContain("A few days away");
  });

  test("has the key and the place, and is read back as both", () => {
    const { read, write } = ofGroup(key);
    const parts = (url: string) => new URL(url, "https://chat.example.com");
    for (const at of [
      { page: "home", id: null },
      { page: "job", id: "abc123" },
      { page: "agent", id: "agent_1_2" },
    ] as const) {
      const { pathname, hash } = parts(write(at));
      expect(hash).toStartWith(`#${key}`);
      // The server gives this page at /group whatever the job, and not at every /job/.
      expect(pathname).toBe("/group");
      expect(read(pathname, hash)).toEqual(at);
    }
    expect(read("/job/abc123", `#${key}`)).toEqual({ page: "job", id: "abc123" });
  });
});
