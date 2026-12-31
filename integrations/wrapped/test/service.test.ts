import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WrappedOverview } from "../../../dashboard/server/types.ts";
import { CronStore } from "../../../src/cron/store.ts";
import { GhostPrefsStore } from "../../../src/ghost/prefs.ts";
import { IdeationObserver } from "../../../src/ideation/observer.ts";
import { draftDirectory, eraseIdeations } from "../../../src/ideation/portal.ts";
import { pageStillToGive } from "../../../src/ideation/settle.ts";
import { IdeationStore } from "../../../src/ideation/store.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { StateStore } from "../../../src/sessions/store.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { homeWallClockMs } from "../../../src/util/clock.ts";
import { until } from "../../../tests/helpers/wait.ts";
import { wrapped } from "../index.ts";
import { checkpoints, runScope, studyCutoff } from "../src/checkpoint.ts";
import { activity, collect, roster } from "../src/collect.ts";
import { wrappedRoutes } from "../src/dashboard.ts";
import { queue } from "../src/delivery.ts";
import {
  compose,
  copyedit,
  critique,
  reconsiderYear,
  researchYear,
  studySources,
} from "../src/editor.ts";
import { produce } from "../src/production.ts";
import { considerReflections, reflectionSchema } from "../src/reflections.ts";
import { render } from "../src/render.ts";
import { originals, yearArchive } from "../src/research.ts";
import { checkScenes, illustrate } from "../src/scenes.ts";
import { activityStats } from "../src/stats.ts";
import { type Story, validate } from "../src/story.ts";
import { structured } from "../src/structured.ts";
import {
  assessment,
  book,
  chat,
  check,
  config,
  db,
  directedReply,
  dm,
  exampleIcon,
  exampleJpeg,
  group,
  groupStory,
  illustratedMap,
  inItsOwnWorld,
  message,
  now,
  person,
  plan,
  reflectionNotes,
  root,
  sceneOrder,
  sms,
  story,
  year,
} from "./_world.ts";

inItsOwnWorld();

test("eligibility uses distinct active days and excludes group chatter, disabled sessions, opted out texts and impostors", () => {
  expect(
    roster(config, chat, book, now, year)
      .map((r) => r.key)
      .sort(),
  ).toEqual([dm, group]);
  expect(
    activity(Array(300).fill({ at: now, text: "hi", fromMe: false }), config.announcements, now),
  ).toEqual({ recent: 1, recommended: false });
  expect(() => collect(config, "+15550102003", year, now, false)).toThrow();
  db.run("UPDATE message SET text='someone chatting' WHERE rowid>=120");
  expect(() => collect(config, group, year, now, false)).toThrow("Insufficient");
  const prefs = new GhostPrefsStore(root);
  prefs.upsert(dm, { enabled: false });
  prefs.close();
  const texts = new SmsStore(root);
  texts.setOptedOut("+15550102002", "STOP", now);
  texts.close();
  expect(() => collect(config, sms, year, now, false)).toThrow("off");
  expect(roster(config, chat, book, now, year).filter((r) => !r.otherReason)).toHaveLength(0);
});

test("a snooze keeps the chat visible for private drafts and pauses all offers until inbound or expiry", async () => {
  const prefs = new GhostPrefsStore(root);
  const store = new IdeationStore(root);
  const state = new Database(join(root, "db", "state.db"));
  const until = now + 3600000;
  const lookup = (at: number) => roster(config, chat, book, at, year).find((r) => r.key === dm);
  try {
    prefs.setSnooze(dm, until, now);
    expect(lookup(now)).toMatchObject({ snoozeUntilMs: until, yearDays: 13, proactive: true });
    expect(lookup(until)?.snoozeUntilMs).toBeNull();
    const data = collect(config, dm, year, now, false);
    const html = render(validate(data, story), "sky");
    const file = join(root, "page.html");
    writeFileSync(file, html);
    const options = {
      config,
      store,
      data,
      story,
      file,
      html,
      now,
      check,
      image: await exampleJpeg(),
      icon: await exampleIcon(),
    };
    for (const when of ["reply", "direct", "now"] as const) {
      await expect(queue({ ...options, when })).rejects.toThrow("Delivery is paused");
    }
    expect(store.lastForThread(dm, `wrapped-${year}`)).toBeNull();
    const runs: string[][] = [];
    const app = wrappedRoutes({
      config,
      chatDb: chat,
      contacts: book,
      label: (k) => k,
      run: async (job) => {
        runs.push(job.args);
      },
    });
    const rows = ((await (await app.request("/?year=2023")).json()) as WrappedOverview).rows;
    const row = rows.find((r) => r.label === dm)!;
    expect(row).toMatchObject({ state: "available", snoozeUntilMs: until });
    const post = (body: unknown) =>
      app.request(`/2023/${row.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ action: "auto", theme: "sky", when: "reply" })).status).toBe(409);
    expect(
      (await post({ action: "approve", theme: "sky", when: "now", version: "aaaaaaaaaaaaaaaa" }))
        .status,
    ).toBe(409);
    expect((await post({ action: "draft" })).status).toBe(202);
    expect(runs).toEqual([["draft"]]);
    state.run("UPDATE sessions SET last_inbound_ms=? WHERE session_key=?", [now + 1, dm]);
    expect(lookup(now + 2)?.snoozeUntilMs).toBeNull();
    await queue({ ...options, when: "now" });
    expect(store.lastForThread(dm, `wrapped-${year}`)?.status).toBe("ready");
  } finally {
    state.close();
    store.close();
    prefs.close();
  }
});

test("the group sees only addressed messages in that room, with no direct chat quotes", () => {
  const data = collect(config, group, year, now, false);
  const page = validate(data, groupStory());
  expect(page.group).toBe(true);
  expect(page.days).toBe(12);
  expect(data.lines.every((l) => l.text.startsWith("Edmund,"))).toBe(true);
  expect(() => validate(data, story)).toThrow();
  expect(render(page, "sky")).not.toContain("Sam’s");
  expect(render(page, "sky")).not.toContain(person);
});

test("covers all parts of the year and rejects loose quotes, invented references and a critical second read", async () => {
  const data = collect(config, dm, year, now, false);
  const draft = await compose(data, async (_, input) => {
    const messages = (input as { messages: [number, string, string][] }).messages;
    expect(messages).toHaveLength(13);
    expect(messages[0]?.[1]).toBe("01-12");
    return story;
  });
  expect(validate(data, draft).messages).toBe(13);
  expect(() =>
    validate(data, { ...draft, preview: { ...draft.preview, description: draft.opening.text } }),
  ).toThrow("lock-screen");
  expect(() =>
    validate(data, { ...story, opening: { ...story.opening, text: "made up" } }),
  ).toThrow("quote");
  expect(() => validate(data, { ...story, opening: { ...story.opening, id: 66 } })).toThrow(
    "Missing",
  );
  expect(() =>
    validate(data, {
      ...story,
      opening: { ...story.opening, id: 10, text: "map", caption: "First" },
    }),
  ).toThrow("early");
  await expect(
    critique(data, draft, async () => ({
      ...assessment,
      approved: false,
      issues: ["Too generic"],
    })),
  ).rejects.toThrow("Too generic");
  await expect(
    critique(data, draft, async (_, __, format) =>
      format.schema.parse({
        ...assessment,
        approved: false,
        issues: ["Long concern. ".repeat(60)],
      }),
    ),
  ).rejects.toThrow("Revise before preview. Long concern.");
});

test("private reflection research checks the audience, separate dates and a shared choice", async () => {
  const data = collect(config, dm, year, now, false);
  const sources = await studySources(data, async () => {
    throw Error("unexpected sampling");
  });
  const checked = await considerReflections(
    data,
    sources.messages,
    async (_, input) => {
      expect((input as { messages: unknown[] }).messages.length).toBe(13);
      return reflectionNotes;
    },
    plan,
  );
  const schema = reflectionSchema(originals(data));
  for (const ids of [
    [4, 4],
    [4, 7, 110],
  ]) {
    expect(() => schema.parse({ ...checked, candid: { ...checked.candid, ids } })).toThrow(
      "independent dates",
    );
  }
  expect(() => schema.parse({ ...checked, advice: { ...checked.advice, ids: [5, 11] } })).toThrow(
    "choice",
  );
  const drafted = await compose(
    data,
    async (_, input) => {
      expect(input).toMatchObject({ reflectionNotes });
      return story;
    },
    "",
    sources,
    undefined,
    plan,
    checked,
  );
  expect(render(validate(data, drafted), "sky")).not.toContain(checked.poorFit);
  // A writer may find a stronger choice in the observations than the proposed angle.
  const alternate = structuredClone(story);
  alternate.reflections.candid.ids = [2, 5];
  expect(await compose(data, async () => alternate, "", sources, undefined, plan, checked)).toEqual(
    alternate,
  );
  const other = structuredClone(story);
  other.reflections.advice.ids = [5, 11];
  await expect(
    compose(data, async () => other, "", sources, undefined, plan, checked),
  ).rejects.toThrow("same documented choice");
});

test("the group reflection brief stays with shared activities and their evidence", async () => {
  const data = collect(config, group, year, now, false);
  const messages = originals(data);
  const notes = JSON.parse(
    JSON.stringify(reflectionNotes, (key, value) =>
      key === "ids" ? value.map((id: number) => id + 100) : value,
    ),
  );
  const brief = await considerReflections(
    data,
    messages,
    async (instruction, input) => {
      expect(instruction).toContain("Speak only of shared activities");
      expect(instruction).not.toContain("a different part of their life");
      expect(
        (input as { messages: [number, string, string][] }).messages.every(([id]) => id > 100),
      ).toBe(true);
      return notes;
    },
    {},
  );
  expect(brief).toEqual(notes);
  expect(() => reflectionSchema(messages).parse(reflectionNotes)).toThrow("independent dates");
});

test("an editor cannot approve a story without identifying its insight, tension and practical effect", async () => {
  const data = collect(config, dm, year, now, false);
  for (const field of Object.keys(assessment))
    await expect(
      critique(data, story, async () => ({
        ...assessment,
        [field]: null,
        approved: true,
        issues: [],
      })),
    ).rejects.toThrow("Revise before preview");
});

test("numbers use only eligible messages, with matching totals for every view", () => {
  for (const [key, draft] of [
    [dm, story],
    [group, groupStory()],
  ] as const) {
    const yearData = collect(config, key, year, now, false);
    const page = validate(yearData, draft);
    for (const cells of [page.stats.months, page.stats.weekdays, page.stats.hours])
      expect(cells.reduce((a, b) => a + b, 0)).toBe(page.messages);
    expect(page.stats.messagesPerDay).toBe(page.messages / page.days);
    expect(page.stats.daysPerWeek).toBe((page.days * 7) / page.stats.windowDays);
    expect(page.stats.messagesPerWeek).toBe((page.messages * 7) / page.stats.windowDays);
    const html = render(page, "sky");
    expect(html).toContain("Messages per active day");
    expect(html).toContain('id="browse-month"');
    expect(html).toContain("Around the clock");
    expect(html).not.toContain("music.currentTime =");
    expect(html).toContain("linearRampToValueAtTime");
  }
});

test("a leap day and both repeats of 1 AM use the Eastern calendar", () => {
  const messages = [
    "2024-02-29T04:30:00Z",
    "2024-02-29T17:00:00Z",
    "2024-03-01T16:00:00Z",
    "2024-11-03T05:25:00Z",
    "2024-11-03T06:25:00Z",
  ].map((stamp, id) => ({
    id,
    text: id ? "one two" : "what’s that??",
    fromMe: false,
    at: Date.parse(stamp),
  }));
  const result = activityStats(
    messages,
    ["2024-02-28", "2024-02-29", "2024-03-01", "2024-11-03"],
    "2024-11-04",
  );
  expect(result).toMatchObject({
    peakCount: 2,
    peakDay: "2024-11-03",
    longest: 3,
    streakStart: "2024-02-28",
    streakEnd: "2024-03-01",
    median: 1,
    words: 10,
    questions: 1,
    wordsPerMessage: 2,
    peakHour: 1,
  });
  expect(result.hours[1]).toBe(2);
  expect(result.hours[23]).toBe(1);
  expect(result.months[1]).toBe(2);
  expect(result.windowDays).toBe(251);
});

test("reflections need independent evidence, span time and stay out of the link preview", () => {
  const data = collect(config, dm, year, now, false);
  const page = validate(data, story);
  expect(page.insights[0]).toMatchObject({ dates: ["2023-02-12", "2023-07-12"] });
  expect(JSON.stringify(page)).not.toContain('"ids"');
  const html = render(page, "sky");
  expect(html.match(/<section /g)).toHaveLength(10);
  expect(html).toContain("Advice for 2024");
  expect(html).toContain("What you may not know about yourself");
  expect(html).toContain(story.reflections.unseen.turn);
  expect(html.indexOf(story.portrait.line)).toBeGreaterThan(html.indexOf('id="restart"'));
  expect(html.split("</head>")[0]).not.toContain(story.portrait.line);
  expect(() => validate(data, { ...story, portrait: { ...story.portrait, ids: [1, 1] } })).toThrow(
    "different dates",
  );
  expect(() =>
    validate(data, { ...story, portrait: { ...story.portrait, line: story.closing.wish } }),
  ).toThrow("new final line");
  expect(html).toContain("Something no one else will tell you");
  expect(html).toContain(story.reflections.candid.turn);
  expect(html).toContain("data:audio/mpeg;base64,");
  expect(html).not.toContain("scroll-snap-type");
  expect(html.split("</head>")[0]).not.toContain(story.reflections.advice.body);
  const wrong = structuredClone(story);
  wrong.reflections.insights[0].ids = [1, 2];
  expect(validate(data, wrong).insights[0]?.dates).toHaveLength(2);
  const oneDay = structuredClone(story);
  oneDay.reflections.advice.ids = [4, 4];
  expect(() => validate(data, oneDay)).toThrow("different dates");
  const outside = groupStory();
  outside.reflections.candid.ids = [1, 5];
  expect(() => validate(collect(config, group, year, now, false), outside)).toThrow("Missing");
  const privateTurn = structuredClone(story);
  privateTurn.reflections.candid.turn = "Call 555-123-4567 now.";
  expect(() => validate(data, privateTurn)).toThrow("identifying");
  const repeated = structuredClone(story);
  repeated.reflections.candid.title = "Something no one else will tell you";
  expect(() => validate(data, repeated)).toThrow("chapter label");
});

test("dashboard runs two drafts at once, returns after navigation and refuses an unreviewed publication", async () => {
  const pending: Array<() => void> = [];
  const texts = new SmsStore(root);
  for (let i = 0; i < 26; i++)
    texts.record({
      conversation: "+15550102002",
      direction: "in",
      body: "Hello",
      atMs: now - (i + 1) * 86400000,
    });
  for (let i = 1; i <= 12; i++)
    texts.record({
      conversation: "+15550102002",
      direction: "in",
      body: "Hello",
      atMs: homeWallClockMs(year, i, 2),
    });
  texts.close();
  const service = wrappedRoutes({
    config,
    contacts: book,
    chatDb: chat,
    label: (k) => k,
    run: async (job) => {
      job.progress("3/7 · Investigate · directed by this chat’s Edmund · example-model");
      job.progress("Checking the evidence");
      await new Promise<void>((resolve) => pending.push(resolve));
      writeFileSync(join(job.dir, "story.json"), JSON.stringify(story));
      writeFileSync(
        join(job.dir, "review.json"),
        JSON.stringify({
          editor: "model",
          versions: { sky: "1234567890abcdef" },
          months: ["2023-02"],
        }),
      );
    },
  });
  const list = async () =>
    ((await (await service.request("/?year=2023")).json()) as WrappedOverview).rows;
  const start = async (id: string, action = "draft") =>
    service.request(`/2023/${id}`, {
      method: "POST",
      body: JSON.stringify({ action }),
      headers: { "content-type": "application/json" },
    });
  const ids = (await list()).map((r) => r.id);
  expect(ids.length).toBe(3);
  for (const id of ids) expect((await start(id)).status).toBe(202);
  expect((await start(ids[0]!)).status).toBe(409);
  expect(pending.length).toBe(2);
  expect((await list()).find((r) => r.id === ids[0])).toMatchObject({
    progress: { phase: "Investigate", current: 3, total: 7, director: "example-model" },
    detail: "Checking the evidence",
  });
  pending[0]!();
  await until(() => pending.length === 3);
  // A reviewed edition should be publishable while the other two drafts
  // are still running. The first recipient must still be locked throughout.
  const approval = await service.request(`/2023/${ids[0]}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action: "approve",
      theme: "sky",
      when: "now",
      version: "1234567890abcdef",
    }),
  });
  expect(approval.status).toBe(202);
  expect(pending).toHaveLength(4);
  expect((await start(ids[0]!, "discard")).status).toBe(409);
  pending[3]!();
  pending[1]!();
  pending[2]!();
  await until(async () => (await list()).filter((r) => r.state === "review").length === 2);
  expect((await start(ids[1]!, "approve")).status).toBe(400);
  expect((await start(ids[1]!, "discard")).status).toBe(200);
  expect((await list()).some((r: { state: string }) => r.state === "available")).toBe(true);
});

test("approved group delivery survives reload, requires the same audience and a matching outgoing message", async () => {
  const data = collect(config, group, year, now, false);
  const s = groupStory();
  const html = render(validate(data, s), "sky");
  const file = join(root, "page.html");
  writeFileSync(file, html);
  const store = new IdeationStore(root);
  const options = {
    image: await exampleJpeg(),
    icon: await exampleIcon(),
    config,
    store,
    data,
    story: s,
    now,
    file,
    html,
    check,
    when: "direct" as const,
  };
  try {
    await queue(options);
    await expect(queue(options)).rejects.toThrow("already");
    const page = store.lastForThread(group, `wrapped-${year}`)!;
    expect(page.title).toBe("Our 2023 · The creek map");
    expect(page.title).not.toContain("Sam");
    const crons = new CronStore(root);
    const event = crons.listActive(group)[0]!.systemEvent!;
    crons.close();
    expect(pageStillToGive(config, group, event, chat)).toBe(true);
    const prefs = new GhostPrefsStore(root);
    prefs.setSnooze(group, now + 600000, now);
    expect(pageStillToGive(config, group, event, chat)).toBe(false);
    prefs.setSnooze(group, null);
    prefs.close();
    config.allowlist.groups = [];
    expect(pageStillToGive(config, group, event, chat)).toBe(false);
    config.allowlist.groups = ["iMessage;+;chat123"];
    const observer = new IdeationObserver({
      config,
      contacts: book,
      store,
      chatDb: chat,
      agents: {} as never,
    });
    expect(observer.heldPageBlock(group, now)?.block).toContain(page.url!);
    db.run("DELETE FROM chat_handle_join WHERE chat_id=2 AND handle_id=2");
    expect(pageStillToGive(config, group, event, chat)).toBe(false);
    expect(observer.heldPageBlock(group, now)).toBeNull();
    db.run("INSERT INTO chat_handle_join VALUES (2,2)");
    const status = async () => {
      const router = wrappedRoutes({ config, contacts: book, chatDb: chat, label: (k) => k });
      const result = await router.request("/?year=2023");
      return ((await result.json()) as WrappedOverview).rows.find((r) => r.label === group)?.state;
    };
    message(901, 1, now + 1, true, page.url!);
    message(902, 2, now + 2, false, page.url!);
    expect(await status()).toBe("waiting");
    for (let i = 0; i < 510; i++) message(1000 + i, 2, now + 3 + i, true, "Ordinary replies");
    message(903, 2, now + 515, true, page.url!);
    expect(await status()).toBe("delivered");
    expect(pageStillToGive(config, group, event, chat)).toBe(false);
    store.withdraw(page.id, "testing");
    expect(await status()).toBe("delivered");
    await expect(queue(options)).rejects.toThrow("already");
    const drafts = draftDirectory(root, group);
    mkdirSync(drafts, { recursive: true });
    eraseIdeations(root, group);
    expect(store.get(page.id)).toBeNull();
    expect(await Bun.file(file).exists()).toBe(true);
    observer.stop();
  } finally {
    store.close();
  }
});

test("groups without proactive enrollment can receive a reply, an explicit opt-out takes precedence", () => {
  const prefs = new GhostPrefsStore(root);
  prefs.upsert(group, { enabled: false });
  expect(roster(config, chat, book, now, year).find((p) => p.key === group)?.proactive).toBe(false);
  prefs.upsert(group, { enabled: false, disabledAtMs: now });
  expect(() => collect(config, group, year, now, false)).toThrow("off");
  prefs.close();
});

test("SMS group delivery is scoped to the group transcript and respects each member's STOP", async () => {
  const key = "sms:group:CH123";
  const conversation = "CH123";
  const state = new StateStore(root);
  state.upsertSession({
    sessionKey: key,
    chatGuid: "sms:CH123",
    isGroup: 1,
    lastInboundMs: now,
    lastOutboundMs: now,
    claudeSessionId: null,
  });
  state.close();
  const sms = new SmsStore(root);
  sms.upsertGroup({
    conversationSid: conversation,
    friendlyName: "Map club",
    participants: [person, "+15550102002"],
  });
  for (let m = 1; m <= 12; m++)
    sms.record({
      conversation,
      direction: "in",
      fromHandle: person,
      atMs: homeWallClockMs(year, m, 12, 10),
      body: `Edmund, ${m === 1 ? story.opening.text : m === 11 ? story.closing.text : `Work on the map ${m}`}`,
    });
  for (let i = 0; i < 26; i++)
    sms.record({
      conversation,
      direction: "in",
      body: "Edmund, hello",
      atMs: now - (i + 1) * 86400000,
    });
  const data = collect(config, key, year, now, false);
  const html = render(validate(data, story), "sky");
  const file = join(root, "sms.html");
  writeFileSync(file, html);
  const store = new IdeationStore(root);
  const observer = new IdeationObserver({
    config,
    contacts: book,
    store,
    chatDb: chat,
    sms,
    agents: {} as never,
  });
  try {
    await queue({
      config,
      store,
      data,
      story,
      now,
      file,
      html,
      image: await exampleJpeg(),
      icon: await exampleIcon(),
      check,
      when: "reply",
    });
    const page = store.lastForThread(key, `wrapped-${year}`)!;
    sms.record({ conversation: person, direction: "out", body: page.url!, atMs: now + 1 });
    expect(observer.heldPageBlock(key, now)).not.toBeNull();
    sms.record({ conversation, direction: "out", body: page.url!, atMs: now + 2 });
    expect(observer.heldPageBlock(key, now)).toBeNull();
    expect(store.get(page.id)?.deliveredMs).toBe(now + 2);
    sms.setOptedOut(person, "STOP", now);
    expect(() => collect(config, key, year, now, false)).toThrow("unavailable");
  } finally {
    observer.stop();
    store.close();
    sms.close();
  }
});

test("a saved study freezes the start of the run but still reads edits inside the window", async () => {
  const dir = join(root, "cutoff");
  const through = homeWallClockMs(year, 11, 30);
  const data = collect(config, dm, year, now, false, false, through);
  expect(data.lines.some((m) => m.id === 12)).toBe(false);
  const scope = runScope(data, config, "author", "first instructions");
  const parse = (value: unknown) => Number(value);
  let calls = 0;
  const run = async () => ++calls;
  const saved = checkpoints(dir, scope);
  await saved.step("study", null, parse, run);
  await saved.step("commission", 1, parse, run);
  expect(studyCutoff(dir)).toBe(through);
  message(90, 1, homeWallClockMs(year, 12, 15), false, "A later addition");
  const refresh = () => collect(config, dm, year, now, false, false, studyCutoff(dir));
  expect(refresh().lines).toEqual(data.lines);
  const revised = checkpoints(dir, runScope(refresh(), config, "author", "new instructions"), {
    resume: true,
  });
  expect(await revised.step("study", null, parse, run)).toBe(1);
  expect(await revised.step("commission", 1, parse, run)).toBe(3);
  db.run("UPDATE message SET date_retracted=1 WHERE rowid=1");
  const changed = checkpoints(dir, runScope(refresh(), config, "author", "new instructions"), {
    resume: true,
  });
  await expect(changed.step("study", null, parse, run)).rejects.toThrow("No new research ran");
  expect(calls).toBe(3);
});

test.each([
  "6804e267ebcedbc83cd21214ceffbb2ce0e62560745583ae5871614778e5fadd",
  "73585e31cd064673a02635f9fb4dee83a65ee603a07f37586ea08e43133afcce",
])(
  "a saved study from build %s migrates only for identical sources and settings",
  async (build) => {
    const data = collect(config, dm, year, now, false);
    const dir = join(root, "old");
    const path = join(dir, ".workflow", "study.json");
    const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
    const original = hash([
      build,
      data.sessionKey,
      year,
      data.audience,
      data.firstName,
      "2023-12-31",
      data.lines,
      data.notes,
      data.projects,
      "keep",
      "author",
      config.ideation.model,
    ]);
    const key = hash([original, "study", null]);
    mkdirSync(join(dir, ".workflow"), { recursive: true });
    writeFileSync(path, JSON.stringify({ key, value: 42, checksum: hash([key, 42]) }));
    const resume = (author: string) =>
      checkpoints(dir, runScope(data, config, author, "keep"), { resume: true }).step(
        "study",
        null,
        Number,
        async () => {
          throw Error("Unexpected research");
        },
      );
    await expect(resume("another model")).rejects.toThrow("No new research ran");
    expect(await resume("author")).toBe(42);
    expect((await Bun.file(path).json()).key).not.toBe(key);
    expect(studyCutoff(dir)).toBe(data.until);
    expect(await resume("author")).toBe(42);
  },
);

test("Resume during follow-up research skips the first read and still checks the missed months", async () => {
  const data = collect(config, dm, year, now, false);
  const dir = join(root, "firstpass");
  let reads = 0;
  let checks = 0;
  const writer = async (instruction: string) => {
    if (instruction.startsWith("Find the story that might")) {
      checks++;
      if (checks === 1) throw Error("Follow-up interrupted");
      return { ...plan, reconsidered: [2] };
    }
    if (instruction.startsWith("Find the story")) {
      reads++;
      return plan;
    }
    throw Error("Ready to direct");
  };
  const run = (resume: boolean) => produce(data, config, dir, "", false, writer, writer, resume);
  await expect(run(false)).rejects.toThrow("Follow-up interrupted");
  expect(studyCutoff(dir)).toBe(data.until);
  expect(await Bun.file(join(dir, ".workflow", "study.json")).exists()).toBe(false);
  const saved = await Bun.file(join(dir, ".workflow", "firstpass.json")).text();
  expect(saved).not.toContain(data.lines[0]!.text);
  await expect(run(true)).rejects.toThrow("Ready to direct");
  expect([reads, checks]).toEqual([1, 2]);
});

test("Resume after a copyedit failure skips the year, investigations and all three rejected drafts", async () => {
  const data = collect(config, dm, year, now, false);
  const dir = join(root, "resume-copyedit");
  const counts = { research: 0, direction: 0, drafts: 0, reviews: 0, edits: 0 };
  const worker = async (instruction: string, input: unknown) => {
    if (instruction.startsWith("Find the story that might")) return { ...plan, reconsidered: [2] };
    if (instruction.startsWith("Find the story")) {
      counts.research++;
      return plan;
    }
    const directed = directedReply(instruction);
    if (directed) {
      counts.direction++;
      return directed;
    }
    if (instruction.startsWith("You are an independent editor")) {
      counts.reviews++;
      const approved = (input as { story: Story }).story.opening.caption === "On the bend";
      return { ...assessment, approved, issues: approved ? [] : ["Correct the caption"] };
    }
    if (instruction.startsWith("Make a minimal copy edit")) {
      counts.edits++;
      expect(input).toMatchObject({ story: { opening: { caption: "The third map" } } });
      expect((input as { feedback: string }).feedback).toContain("Correct the caption");
      if (counts.edits === 1) throw new Error("Copyedit interrupted");
      return { edits: [{ field: "opening.caption", value: "On the bend" }] };
    }
    if (instruction.startsWith("Illustrate")) {
      const batch = (input as { chapters: { chapter: string }[] }).chapters;
      return { scenes: batch.map((c) => illustratedMap().scenes[sceneOrder.indexOf(c.chapter)]) };
    }
    const caption = ["The first map", "The second map", "The third map"][counts.drafts++];
    return { ...story, opening: { ...story.opening, caption } };
  };
  const run = (resume: boolean) =>
    produce(data, config, dir, "unchanged", false, worker, worker, resume);
  await expect(run(false)).rejects.toThrow("Copyedit interrupted");
  expect(counts).toEqual({ research: 1, direction: 5, drafts: 3, reviews: 3, edits: 1 });
  expect(await Bun.file(join(dir, ".workflow/story.json")).exists()).toBe(false);
  const result = await run(true);
  expect(result.story.opening.caption).toBe("On the bend");
  expect(counts).toEqual({ research: 1, direction: 5, drafts: 3, reviews: 4, edits: 2 });
  expect(await Bun.file(join(dir, "review.json")).exists()).toBe(false);
});

test("strict Resume never spends on a replacement study and leaves the original recoverable", async () => {
  const data = collect(config, dm, year, now, false);
  const dir = join(root, "mismatch");
  const worker = async (instruction: string) => {
    if (instruction.startsWith("Find the story that might")) return { ...plan, reconsidered: [2] };
    if (instruction.startsWith("Find the story")) return plan;
    throw Error("Stopped after study");
  };
  let calls = 0;
  const stopped = async () => {
    calls++;
    throw Error("Stopped at direction");
  };
  const resume = (chat: typeof data) =>
    produce(chat, config, dir, "", false, stopped, stopped, true);
  await expect(resume(data)).rejects.toThrow("missing or damaged");
  await expect(produce(data, config, dir, "", false, worker, worker)).rejects.toThrow(
    "Stopped after study",
  );
  const path = join(dir, ".workflow/study.json");
  const original = await Bun.file(path).text();
  for (const change of [
    { sessionKey: group },
    { audience: "someone joined" },
    { year: year + 1 },
    { lines: data.lines.slice(1) },
    { notes: "A changed note" },
    { projects: ["a new project"] },
  ]) {
    await expect(resume({ ...data, ...change })).rejects.toThrow("No new research ran");
  }
  expect(await Bun.file(path).text()).toBe(original);
  writeFileSync(path, original.slice(0, -1));
  await expect(resume(data)).rejects.toThrow("missing or damaged");
  expect(calls).toBe(0);
  writeFileSync(path, original);
  await expect(resume(data)).rejects.toThrow("Stopped at direction");
  expect(calls).toBe(1);
});

test("a resumed dashboard job keeps the original instructions, counts hits and starts at real work", async () => {
  const dir = join(draftDirectory(root, dm), String(year));
  const work = join(dir, ".workflow");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "study.json"), "{}");
  writeFileSync(join(dir, "direction.txt"), "Leave the surprise out.");
  writeFileSync(join(dir, "failure.txt"), "Copyedit interrupted");
  const stages: string[] = [];
  const jobs: string[][] = [];
  const release = Promise.withResolvers<void>();
  const service = wrappedRoutes({
    config,
    contacts: book,
    chatDb: chat,
    label: (k) => k,
    onStage: (s) => stages.push(s),
    run: async (job) => {
      jobs.push(job.args);
      job.progress("Resumed · study");
      job.progress("Resumed · commission");
      job.progress("5/7 · Write · directed by this chat’s Edmund · example-model");
      job.progress("Correcting flagged passages");
      await release.promise;
    },
  });
  const row = async () =>
    ((await (await service.request("/?year=2023")).json()) as WrappedOverview).rows.find(
      (r) => r.label === dm,
    )!;
  const initial = await row();
  expect(initial.resumable).toBe(true);
  const start = () =>
    service.request(`/2023/${initial.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "draft", resume: true, direction: "" }),
    });
  expect((await start()).status).toBe(202);
  expect(jobs).toEqual([["draft", "--resume"]]);
  expect(await Bun.file(join(dir, "direction.txt")).text()).toBe("Leave the surprise out.");
  expect(stages.join(" ")).not.toContain("Reading the year");
  expect(await row()).toMatchObject({
    state: "building",
    reused: 2,
    progress: { current: 5, phase: "Write" },
  });
  release.resolve();
  await until(async () => (await row())?.state !== "building");
  rmSync(join(work, "study.json"));
  expect((await start()).status).toBe(409);
  expect(jobs).toHaveLength(1);
});

test("a failed illustration resumes only its unfinished batches and rechecks the story", async () => {
  const data = collect(config, dm, year, now, false);
  const dir = join(root, "workflow");
  let studyCalls = 0;
  let reflectionCalls = 0;
  let reviews = 0;
  let writes = 0;
  const painted: string[] = [];
  const worker = async (instruction: string, input: unknown) => {
    if (instruction.startsWith("Find the story that might")) return { ...plan, reconsidered: [2] };
    if (instruction.startsWith("Find the story")) {
      studyCalls++;
      return plan;
    }
    if (instruction.startsWith("Study the person")) reflectionCalls++;
    const directed = directedReply(instruction);
    if (directed) return directed;
    if (instruction.startsWith("You are an independent editor")) {
      expect(JSON.stringify(input)).not.toContain(reflectionNotes.poorFit);
      reviews++;
      return { ...assessment, approved: true, issues: [] };
    }
    if (instruction.startsWith("Illustrate")) {
      const batch = (input as { chapters: { chapter: string }[] }).chapters;
      painted.push(batch[0]!.chapter);
      if (painted.length === 2) throw Error("Interrupted");
      return { scenes: batch.map((c) => illustratedMap().scenes[sceneOrder.indexOf(c.chapter)]) };
    }
    expect(input).toMatchObject({ reflectionNotes });
    writes++;
    return story;
  };
  const run = () => produce(data, config, dir, "", false, worker, worker);
  await expect(run()).rejects.toThrow("Interrupted");
  const result = await run();
  expect(result.research).toMatchObject({ director: "test", investigations: 1, activeMonths: 12 });
  expect(result.images).toHaveLength(14);
  expect(painted.filter((name) => name === "beginning")).toHaveLength(1);
  expect(painted.filter((name) => name === "insights")).toHaveLength(2);
  expect([studyCalls, reflectionCalls, writes, reviews]).toEqual([1, 1, 1, 2]);
  data.audience = "changed";
  await run();
  expect([studyCalls, reflectionCalls, writes, reviews]).toEqual([2, 2, 2, 3]);
  expect(await Bun.file(join(dir, "review.json")).exists()).toBe(false);
});

test("a bad illustration is redrawn on its own without losing the other nine", async () => {
  const { scenes } = illustratedMap();
  const counts: number[] = [];
  const generated = await illustrate(story, async (_, input, format) => {
    const { chapters } = input as { chapters: { chapter: string }[] };
    counts.push(chapters.length);
    const batch = structuredClone(
      chapters.map(({ chapter }) => scenes[sceneOrder.indexOf(chapter)]!),
    );
    if (batch.length === 3 && chapters[0]?.chapter === "insights")
      batch[0]!.shapes[0]![1] = "M500 80 L125 50";
    if (batch.length === 1 && counts.length === 3) expect(chapters[0]?.chapter).toBe("insights");
    return format.schema.parse({
      scenes: batch.map((s) => ({ ...s, shapes: s.shapes.map(([ink, path]) => ({ ink, path })) })),
    });
  });
  expect(counts).toEqual([3, 3, 1, 3, 1, 4]);
  expect(generated).toEqual(checkScenes(story, { scenes }));
});

test("the illustrator must draw ten distinct scenes and use only the chapter's evidence", () => {
  const parsed = checkScenes(story, illustratedMap());
  expect(parsed).toHaveLength(14);
  const fake = illustratedMap();
  fake.scenes[0]!.id = 8;
  expect(() => checkScenes(story, fake)).toThrow("cited");
  const same = illustratedMap();
  same.scenes[4]!.shapes = same.scenes[0]!.shapes;
  expect(() => checkScenes(story, same)).toThrow("different scene");
  const bad = illustratedMap();
  bad.scenes[3]!.shapes[1] = [3, "</script>"];
  expect(() => checkScenes(story, bad)).toThrow("format");
});

test("Right away requires the current individual approval and proactive delivery", async () => {
  const jobs: string[][] = [];
  const app = wrappedRoutes({
    config,
    contacts: book,
    chatDb: chat,
    label: (key) => key,
    run: async (job) => {
      jobs.push(job.args);
    },
  });
  const dir = join(draftDirectory(root, group), String(year));
  mkdirSync(dir, { recursive: true });
  const version = "1234567890abcdef";
  writeFileSync(join(dir, "story.json"), JSON.stringify(groupStory()));
  writeFileSync(
    join(dir, "review.json"),
    JSON.stringify({ editor: "model", versions: { paper: version }, months: ["2023-02"] }),
  );
  const rows = ((await (await app.request("/?year=2023")).json()) as WrappedOverview).rows;
  const id = rows.find((r) => r.group)!.id;
  const post = (action: string, approval = version) =>
    app.request(`/2023/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, theme: "paper", when: "now", version: approval }),
    });
  expect((await post("auto")).status).toBe(400);
  expect((await post("approve", "aaaaaaaaaaaaaaaa")).status).toBe(409);
  const prefs = new GhostPrefsStore(root);
  try {
    prefs.upsert(group, { enabled: false });
    expect((await post("approve")).status).toBe(409);
    expect(jobs).toHaveLength(0);
    prefs.upsert(group, { enabled: true });
    expect((await post("approve")).status).toBe(202);
    expect(jobs).toEqual([["queue", "--theme", "paper", "--when", "now", "--approve", version]]);
  } finally {
    prefs.close();
  }
});

test("automatic queue preserves its mode for each selected chat and surfaces errors", async () => {
  const jobs: string[][] = [];
  const service = wrappedRoutes({
    config,
    contacts: book,
    chatDb: chat,
    label: (key) => key,
    run: async (job) => {
      jobs.push(job.args);
      throw new Error("Not enough evidence");
    },
  });
  const overview = async () =>
    (await (await service.request("/?year=2023")).json()) as WrappedOverview;
  const id = (await overview()).rows.find((r) => r.group)!.id;
  const result = await service.request(`/2023/${id}`, {
    method: "POST",
    body: JSON.stringify({ action: "auto", theme: "paper", when: "direct" }),
    headers: { "content-type": "application/json" },
  });
  expect(result.status).toBe(202);
  await until(async () => (await overview()).rows.find((r) => r.id === id)?.state === "failed");
  expect(jobs).toEqual([["auto", "--theme", "paper", "--when", "direct"]]);
  expect((await overview()).rows.find((r) => !r.group)?.state).toBe("available");
});

test("More chats includes dormant DMs and groups only for their year and requires explicit selection", async () => {
  db.run("DELETE FROM message WHERE rowid BETWEEN 20 AND 45 OR rowid >= 120");
  const state = new Database(join(root, "db", "state.db"));
  state.run("UPDATE sessions SET last_inbound_ms=?", [homeWallClockMs(year, 12, 20)]);
  state.close();
  const jobs: string[][] = [];
  const stages: string[] = [];
  const app = wrappedRoutes({
    config,
    chatDb: chat,
    contacts: book,
    label: (k) => k,
    onStage: (message) => stages.push(message),
    run: async ({ args, dir }) => {
      jobs.push(args);
      if (args[0] === "draft") {
        writeFileSync(join(dir, "story.json"), JSON.stringify(story));
        writeFileSync(
          join(dir, "review.json"),
          JSON.stringify({
            editor: "model",
            versions: { sky: "1234567890abcdef" },
            months: ["2023-02"],
          }),
        );
        writeFileSync(join(dir, "sky.html"), "review");
      }
    },
  });
  const rows = async (y: number) =>
    ((await (await app.request(`/?year=${y}`)).json()) as WrappedOverview).rows;
  expect(await rows(year + 1)).toHaveLength(0);
  const options = await rows(year);
  expect(options).toHaveLength(2);
  const direct = options.find((r) => !r.group)!;
  const room = options.find((r) => r.group)!;
  expect(room.days).toBe(0);
  expect(room.yearDays).toBe(12);
  expect(room.otherReason).toBeTruthy();
  expect(direct.state).toBe("available");
  const post = (id: string, body: unknown) =>
    app.request(`/2023/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await post(room.id, { action: "draft" })).status).toBe(409);
  expect((await post(room.id, { action: "auto", theme: "sky", when: "reply" })).status).toBe(409);
  expect(jobs).toHaveLength(0);
  expect(
    (await post(room.id, { action: "auto", theme: "sky", when: "reply", includeOther: true }))
      .status,
  ).toBe(202);
  expect((await post(direct.id, { action: "draft", includeOther: true })).status).toBe(202);
  await until(async () => (await rows(year)).find((r) => r.id === direct.id)?.state === "review");
  expect((await app.request(`/2023/${direct.id}/sky`)).status).toBe(200);
  expect(
    (
      await post(direct.id, {
        action: "approve",
        theme: "sky",
        when: "reply",
        version: "1234567890abcdef",
      })
    ).status,
  ).toBe(202);
  expect(jobs.map((j) => j[0])).toEqual(["auto", "draft", "queue"]);
  expect(jobs.every((j) => j.includes("--include-other"))).toBe(true);
  expect(stages).toContain(`2023/${direct.id.slice(0, 8)} Ready for review`);
  expect(stages.join(" ")).not.toContain(person);
  expect(() => collect(config, dm, year, now, false)).toThrow("Insufficient");
  expect(collect(config, dm, year, now, false, true).recentDays).toBe(0);
  expect(collect(config, group, year, now, false, true).lines).toHaveLength(12);
  const prefs = new GhostPrefsStore(root);
  prefs.upsert(dm, { enabled: false });
  prefs.close();
  expect(() => collect(config, dm, year, now, false, true)).toThrow("off");
  config.allowlist.groups = [];
  expect(() => collect(config, group, year, now, false, true)).toThrow("not enabled");
});

test("a one-month history stays together and retains all story checks", async () => {
  for (let id = 1; id <= 12; id++)
    db.run("UPDATE message SET date=? WHERE rowid=?", [
      (homeWallClockMs(year, 1, id, 12) - ChatDb.APPLE_EPOCH_MS) * 1e6,
      id,
    ]);
  db.run("DELETE FROM message WHERE rowid=64");
  const data = collect(config, dm, year, now, false, true);
  const draft = await compose(data, async (_, source) => {
    expect((source as { messages: unknown[] }).messages).toHaveLength(12);
    return story;
  });
  expect(validate(data, draft).days).toBe(12);
  expect(() =>
    validate(data, { ...story, opening: { ...story.opening, text: "Invented" } }),
  ).toThrow("quote");
  db.run("DELETE FROM message WHERE rowid BETWEEN 5 AND 12");
  expect(() => collect(config, dm, year, now, false, true)).toThrow("six usable messages");
  const app = wrappedRoutes({
    config,
    contacts: book,
    chatDb: chat,
    label: (k) => k,
    run: async () => {
      throw new Error("Unexpected job");
    },
  });
  const row = ((await (await app.request("/?year=2023")).json()) as WrappedOverview).rows.find(
    (r) => r.label === dm,
  )!;
  expect(row.state).toBe("insufficient");
  expect(
    (
      await app.request(`/2023/${row.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "draft", includeOther: true }),
      })
    ).status,
  ).toBe(409);
  db.run("UPDATE message SET text='people talking to each other' WHERE rowid>=101");
  expect(roster(config, chat, book, now, year).some((p) => p.key === group)).toBe(false);
});

test("a fresh look follows the gaps in the actual findings and may change the story", async () => {
  const data = collect(config, dm, year, now, false);
  const sources = await studySources(data, async () => {
    throw Error("Unexpected batch");
  });
  const revised = {
    ...plan,
    findings: [{ ...plan.findings[0]!, alternative: "The creek moved too", evidence: [2, 7, 9] }],
  };
  const observed = await reconsiderYear(config, data, sources, plan, async (_, input) => {
    const { previous, rows } = input as { previous: typeof plan; rows: [number, string, string][] };
    expect(previous).toEqual(plan);
    expect(rows.map((r) => r[0])).toContain(2);
    expect(rows.some((r) => plan.findings[0]!.evidence.includes(r[0]))).toBe(false);
    return { ...revised, reconsidered: [2, 7] };
  });
  expect(observed).toEqual(revised);
  await expect(
    reconsiderYear(config, data, sources, plan, async () => ({ ...plan, reconsidered: [10] })),
  ).rejects.toThrow();
  const complete = {
    ...plan,
    findings: [{ ...plan.findings[0]!, evidence: sources.messages.map((m) => m.id) }],
  };
  const outcome = await reconsiderYear(config, data, sources, complete, async () => {
    throw Error("No gaps");
  });
  expect(outcome).toEqual(complete);
  await critique(
    data,
    story,
    async (_, input) => {
      const { coverage, findings } = input as {
        coverage: { months: Record<string, { available: number; inStory: number }> };
        findings: unknown;
      };
      expect(findings).toEqual(revised.findings);
      expect(Object.values(coverage.months).reduce((sum, m) => sum + m.available, 0)).toBe(13);
      expect(coverage.months["2023-02"]?.inStory).toBe(1);
      return { ...assessment, approved: true, issues: [] };
    },
    observed,
  );
});

test("the researcher receives the whole year, even the end of long messages and very busy weeks", async () => {
  const data = collect(config, dm, year, now, false);
  const first = data.lines[0]!;
  first.text += `${"x".repeat(5000)}because the creek moved.`;
  for (let i = 0; i < 400; i++)
    data.lines.push({ ...first, id: i + 200, text: `An unselected day ${i}` });
  data.lines.push(
    { ...first, id: 910, text: "email me@example.org" },
    { ...first, id: 911, at: data.until + 1, text: "future" },
    { ...first, id: 912, text: "reply", fromMe: true },
  );
  const sources = await studySources(data, async () => {
    throw Error("unexpected sampling");
  });
  const { expanded } = await researchYear(config, data, sources, async (_, input) => {
    const rows = (input as { rows: [number, string, string][] }).rows;
    if ("overlooked" in (input as object)) {
      expect(rows.map((r) => r[0])).toContain(2);
      expect(rows.some((r) => [1, 5, 10].includes(r[0]))).toBe(false);
      return { ...plan, reconsidered: [2] };
    }
    expect(rows).toHaveLength(413);
    expect(rows[0]?.[2]).toContain("because the creek moved.");
    expect(rows.at(-1)?.[0]).toBe(599);
    return plan;
  });
  expect(expanded.messages).toEqual(sources.messages);
  await critique(data, story, async (_, input) => {
    expect(JSON.stringify(input)).toContain("because the creek moved.");
    return { ...assessment, approved: true, issues: [] };
  });
  await expect(
    researchYear(config, data, sources, async () => ({
      ...plan,
      findings: [{ ...plan.findings[0], evidence: [912] }],
    })),
  ).rejects.toThrow();
});

test("an oversized archive is fully indexed without losing text or restricting later research to the index", async () => {
  const data = collect(config, dm, year, now, false);
  const first = data.lines[0]!;
  first.text += `${"z ".repeat(185000)}tail`;
  const chunks: string[] = [];
  const sources = await studySources(
    data,
    async (_, input) => {
      const rows = input as { id: number; text: string }[];
      chunks.push(
        rows
          .filter((r) => r.id === first.id)
          .map((r) => r.text)
          .join(""),
      );
      return { leads: [{ detail: "map", ids: [rows[0]!.id] }] };
    },
    undefined,
    1000,
  );
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join("")).toBe(first.text);
  const { expanded } = await researchYear(config, data, sources, async (_, input) =>
    "overlooked" in (input as object) ? { ...plan, reconsidered: [2] } : plan,
  );
  expect(expanded.messages.map((m) => m.id)).toContain(10);
  expect(expanded.messages[0]?.text).toContain("tail");
});

test("a search can be followed with a new question. Only this audience's dated turns count as evidence", () => {
  const data = collect(config, dm, year, now, false);
  const first = data.lines[0]!;
  data.notes = "Try the footbridge";
  data.projects = ["A trail map"];
  data.lines.push(
    { ...first, id: 511, text: "A high footbridge with a little compass." },
    { ...first, id: 512, text: "an answer", fromMe: true },
    { ...first, id: 513, at: data.until + 1, text: "outside" },
    { ...first, id: 514, text: "write to me@example.com" },
  );
  const log: string[] = [];
  const archive = yearArchive(data, (s) => log.push(s));
  const query = (name: string, args: unknown) => archive.call({ name, args });
  expect(archive.studied([511])).toBe(false);
  expect(JSON.stringify(query("search_year", { phrases: ["footbridge"] }))).toContain("compass");
  const opened = JSON.stringify(query("read_exchange", { id: 511 }));
  expect(opened).toContain("reply only");
  expect(opened).not.toContain("outside");
  expect(opened).not.toContain("example.com");
  expect(archive.studied([511])).toBe(false);
  query("read_notes", {});
  expect(archive.studied([511])).toBe(true);
  expect(archive.studied([1])).toBe(false);
  archive.startFollowup();
  expect(archive.studied([511])).toBe(false);
  expect(query("search_year", { phrases: ["COMPASS"] })).toMatchObject({ total: 1 });
  for (const id of [512, 513, 514, 999]) expect(() => query("read_exchange", { id })).toThrow();
  expect(() => query("search_year", { phrases: ["trail"], sessionKey: "other" })).toThrow();
  expect(() => query("send", {})).toThrow();
  expect(log.join(" ")).not.toContain("footbridge");
  expect(log.join(" ")).not.toContain("compass");
});

test("group research sees only eligible shared turns and no reply or personal history", () => {
  const data = collect(config, group, year, now, false);
  const id = data.lines[0]!.id;
  data.lines.splice(1, 0, { ...data.lines[0]!, id: 929, text: "private reply", fromMe: true });
  const archive = yearArchive(data, () => {});
  expect(JSON.stringify(archive.call({ name: "read_exchange", args: { id } }))).not.toContain(
    "private reply",
  );
  expect(() => archive.call({ name: "read_exchange", args: { id: 1 } })).toThrow();
});

test("an overlong opening is corrected within the copy edit without repeating the story", async () => {
  const data = collect(config, dm, year, now, false);
  let calls = 0;
  const revised = await copyedit(
    data,
    story,
    "Clarify the first scene",
    async (_, input, format) => {
      expect(input).toMatchObject({
        limits: { "opening.context": { max: 180 }, "unseen.turn": { max: 265 } },
      });
      return structured(
        format,
        async (_schema, repair) => {
          calls++;
          if (calls === 2) {
            expect(repair).toContain("opening.context");
            expect(repair).not.toContain("private detail");
          }
          return JSON.stringify({
            edits: [
              {
                field: "opening.context",
                value: calls === 1 ? "private detail ".repeat(13) : "We traced a missing creek.",
              },
            ],
          });
        },
        () => {},
      );
    },
  );
  expect(calls).toBe(2);
  expect(revised.opening.context).toBe("We traced a missing creek.");
  expect(story.opening.context).toBe("The creek was missing from the trail guide.");
});

test("copy editing is restricted to prose and cannot rewrite a quote or evidence", async () => {
  const data = collect(config, dm, year, now, false);
  const fix = (field: string, value: string) =>
    copyedit(data, story, "Check caption", async () => ({ edits: [{ field, value }] }));
  const revised = await fix("opening.caption", "A creek on paper");
  expect(revised.opening).toEqual({ ...story.opening, caption: "A creek on paper" });
  expect(revised.closing).toEqual(story.closing);
  await expect(fix("opening.text", "New quote")).rejects.toThrow();
  await expect(fix("closing.id", "1")).rejects.toThrow();
  await expect(fix("opening.caption", story.opening.caption)).rejects.toThrow("Check caption");
  await expect(fix("opening.context", "Write to test@example.com")).rejects.toThrow("identifying");
});

test("a rejected draft goes back with its evidence, prior text and editor feedback without repeating the year scan", async () => {
  let picks = 0;
  let revisions = 0;
  const writer = async (instruction: string, input: unknown) => {
    if (Array.isArray(input)) {
      picks++;
      return { ids: input.map((line) => line.id) };
    }
    if (instruction.startsWith("You are an independent editor"))
      return {
        ...assessment,
        approved: false,
        issues: ["Do not infer completion from a request."],
      };
    if (instruction.startsWith("Find the story that might")) return { ...plan, reconsidered: [2] };
    if (instruction.startsWith("Find the story")) return plan;
    const directed = directedReply(instruction);
    if (directed) return directed;
    const source = input as {
      messages: [number, string, string][];
      previous?: Story;
      revision: string;
      plan: unknown;
    };
    expect(source.plan).toEqual(plan);
    if (revisions > 0) {
      expect(source.previous).toEqual(story);
      expect(source.messages.some((m) => m[0] === story.opening.id)).toBe(true);
      expect(source.revision).toContain("Do not infer completion");
    }
    revisions++;
    return story;
  };
  await expect(
    wrapped(config, dm, year, join(root, "revision"), { action: "draft" }, writer),
  ).rejects.toThrow("Do not infer completion");
  expect(picks).toBe(0);
  expect(revisions).toBe(3);
  expect(await Bun.file(join(root, "revision", "review.json")).exists()).toBe(false);
});
