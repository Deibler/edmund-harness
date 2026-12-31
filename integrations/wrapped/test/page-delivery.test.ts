/** From a story to a page that is checked in a real browser and sent, or not. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CronStore } from "../../../src/cron/store.ts";
import { GhostPrefsStore } from "../../../src/ghost/prefs.ts";
import { PageChecker } from "../../../src/ideation/page-check.ts";
import { serveIdeation } from "../../../src/ideation/serve.ts";
import { pageStillToGive } from "../../../src/ideation/settle.ts";
import { IdeationStore } from "../../../src/ideation/store.ts";
import { wrapped } from "../index.ts";
import type { Story } from "../src/story.ts";
import {
  assessment,
  chat,
  config,
  directedReply,
  dm,
  illustratedMap,
  inItsOwnWorld,
  person,
  plan,
  root,
  sceneOrder,
  story,
  year,
} from "./_world.ts";

inItsOwnWorld();

test.skipIf(!PageChecker.available())(
  "automatic mode sends only passing stories to the existing handoff and never publishes a rejected one",
  async () => {
    const store = new IdeationStore(root);
    let permit = false;
    let reviews = 0;
    let deliverChecks = 0;
    let edits = 0;
    const newCaption = "Finding the creek on the map";
    const write = async (instruction: string, input: unknown) => {
      if (Array.isArray(input)) return { ids: input.map((line) => line.id) };
      if (instruction.startsWith("You are an independent editor")) {
        reviews++;
        return { ...assessment, approved: true, issues: [] };
      }
      if (instruction.startsWith("Make a minimal copy edit")) {
        edits++;
        return { edits: [{ field: "opening.caption", value: newCaption }] };
      }
      if (instruction.startsWith("Find the story that might"))
        return { ...plan, reconsidered: [2] };
      if (instruction.startsWith("Find the story")) return plan;
      const directed = directedReply(instruction);
      if (directed) return directed;
      if (instruction.startsWith("Illustrate"))
        return {
          scenes: (input as { chapters: { chapter: string }[] }).chapters.map(
            ({ chapter }) => illustratedMap().scenes[sceneOrder.indexOf(chapter)]!,
          ),
        };
      if (instruction.startsWith("Act as the final editor")) {
        deliverChecks++;
        expect(input).toMatchObject({
          images: [
            { chapter: "beginning", sourceIds: [1] },
            { chapter: "interests", sourceIds: [2, 3, 4, 5, 6, 7] },
            { chapter: "project", sourceIds: [1, 4, 7, 10] },
            { chapter: "insights", sourceIds: [2, 7, 5, 10] },
            { chapter: "unseen", sourceIds: [2, 10] },
            { chapter: "candid", sourceIds: [4, 7] },
            { chapter: "advice", sourceIds: [5, 11, 7] },
            { chapter: "letter", sourceIds: [11, 1, 4, 7, 10] },
            { chapter: "numbers", sourceIds: [1, 2, 3, 4, 5, 6, 7, 10, 11] },
            { chapter: "replay", sourceIds: [1, 2, 3, 4, 5, 6, 7, 10, 11] },
            ...[1, 4, 7, 10].map((id, i) => ({
              chapter: `project still ${i + 1}`,
              sourceIds: [id],
            })),
          ],
        });
        const grounded =
          !permit || (input as { story: Story }).story.opening.caption === newCaption;
        return {
          grounded,
          private: true,
          personal: permit,
          suitableForAudience: true,
          warm: true,
          issues: !permit
            ? ["The map needs a more specific detail."]
            : grounded
              ? []
              : ["Check the opening caption."],
        };
      }
      return story;
    };
    try {
      const op = { action: "auto", theme: "sky", when: "reply" } as const;
      await expect(wrapped(config, dm, year, join(root, "declined"), op, write)).rejects.toThrow(
        "The map needs a more specific detail.",
      );
      expect(store.listForSession(dm)).toHaveLength(0);
      expect(edits).toBe(0);
      permit = true;
      const approved = join(root, "approved");
      await wrapped(config, dm, year, approved, op, write);
      const page = store.lastForThread(dm, "wrapped-2023")!;
      expect(page.status).toBe("ready");
      expect(page.deliveredMs).toBeNull();
      const html = await Bun.file(join(approved, "sky.html")).text();
      expect(html).toContain(newCaption);
      expect([reviews, deliverChecks, edits]).toEqual([3, 3, 1]);
      expect(html).toContain('id="scenes"');
      expect(html).not.toContain("The map and its paths");
      const get = (path: string, method = "GET") =>
        serveIdeation(
          new Request(path, {
            method,
            headers: { "User-Agent": "facebookexternalhit/1.1 Facebot Twitterbot/1.0" },
          }),
          root,
          store,
        )!;
      const url = page.url!;
      const response = get(url);
      expect(response.status).toBe(200);
      const published = await response.text();
      const head = published.split("</head>")[0]!;
      const og = Object.fromEntries(
        [...head.matchAll(/<meta property="og:([^"]+)" content="([^"]*)">/g)].map((m) => [
          m[1],
          m[2],
        ]),
      );
      expect(og).toMatchObject({
        title: "Sam’s 2023 · The creek map",
        description: story.preview.description,
        url,
        type: "website",
        site_name: "Edmund",
        image: `${url}thumb.jpg`,
        "image:type": "image/jpeg",
        "image:alt": story.preview.alt,
        "image:width": "1200",
        "image:height": "630",
      });
      expect(head).not.toContain(story.opening.text);
      expect(head).not.toContain(story.invitation);
      expect(head).not.toContain(person);
      expect(head.indexOf("og:title")).toBeLessThan(head.indexOf("<style>"));
      expect(Buffer.byteLength(published)).toBeLessThan(1_000_000);
      const image = get(og.image!);
      expect(image.headers.get("Content-Type")).toBe("image/jpeg");
      const jpeg = Buffer.from(await image.arrayBuffer());
      expect(await new Bun.Image(jpeg).metadata()).toMatchObject({
        format: "jpeg",
        width: 1200,
        height: 630,
      });
      expect(jpeg.equals(await Bun.file(join(approved, "sky.jpg")).bytes())).toBe(true);
      expect(jpeg.equals(await Bun.file(join(approved, "paper.jpg")).bytes())).toBe(false);
      expect(head).toContain(`href="${url}icon.png"`);
      const icon = get(`${url}icon.png`);
      expect(await new Bun.Image(await icon.arrayBuffer()).metadata()).toMatchObject({
        format: "png",
        width: 180,
        height: 180,
      });
      expect(get(og.image!, "HEAD").status).toBe(200);
      expect(store.get(page.id)?.opens).toBe(0);
      expect(store.listUndelivered().map((p) => p.id)).toEqual([page.id]);
      store.withdraw(page.id, "Test link removal");
      expect(get(og.image!).status).toBe(404);
      expect(get(`${url}icon.png`).status).toBe(404);
    } finally {
      store.close();
    }
  },
);

test.skipIf(!PageChecker.available())(
  "a long story passes phone and artwork checks before Right away queues one immediate offer",
  async () => {
    const dir = join(root, "long-story");
    mkdirSync(dir);
    const long = structuredClone(story);
    long.greeting = null;
    for (const topic of long.topics) {
      topic.line =
        "You kept coming back to draw in the little paths between the meadows and the footbridge on the other side of the creek.";
    }
    for (const event of long.project.events) {
      event.text =
        "You tried fitting one last footpath on the page and added pencil marks along the other side of the creek.";
    }
    long.project.title = "The trail leading to the little footbridge";
    writeFileSync(join(dir, "story.json"), JSON.stringify(long));
    writeFileSync(join(dir, "scenes.json"), JSON.stringify(illustratedMap()));
    let reviews = 0;
    await wrapped(
      config,
      dm,
      year,
      dir,
      { action: "review", keepArtwork: true },
      async (instruction) => {
        reviews++;
        if (instruction.startsWith("You are an independent editor"))
          return { ...assessment, approved: true, issues: [] };
        if (instruction.startsWith("Act as the final editor"))
          return {
            grounded: true,
            private: true,
            personal: true,
            suitableForAudience: true,
            warm: true,
            issues: [],
          };
        throw new Error("Unexpected re-generation");
      },
    );
    expect(reviews).toBe(2);
    const proof = await Bun.file(join(dir, "review.json")).json();
    expect(proof.editor).toBe("model");
    const op = {
      action: "queue",
      theme: "sky",
      approval: proof.versions.sky,
      when: "now",
    } as const;
    const prefs = new GhostPrefsStore(root);
    const jobs = new CronStore(root);
    const store = new IdeationStore(root);
    try {
      prefs.upsert(dm, { activeHours: [] });
      await expect(wrapped(config, dm, year, dir, { ...op, when: "direct" })).rejects.toThrow(
        "No available delivery window",
      );
      await expect(
        wrapped(config, dm, year, dir, { ...op, approval: proof.versions.paper }),
      ).rejects.toThrow("exact page");
      config.brown_nose.enabled = false;
      await expect(wrapped(config, dm, year, dir, op)).rejects.toThrow("Proactive delivery");
      expect(jobs.listActive(dm)).toHaveLength(0);
      config.brown_nose.enabled = true;
      await wrapped(config, dm, year, dir, op);
      const pending = jobs.listActive(dm);
      expect(pending).toHaveLength(1);
      const job = pending[0]!;
      expect(job.schedule.kind).toBe("once");
      expect(job.nextFireMs).toBe(job.createdAt);
      expect(pageStillToGive(config, dm, job.systemEvent, chat)).toBe(true);
      expect(store.lastForThread(dm, `wrapped-${year}`)?.deliveredMs).toBeNull();
      prefs.upsert(dm, { enabled: false });
      expect(pageStillToGive(config, dm, job.systemEvent, chat)).toBe(false);
    } finally {
      store.close();
      jobs.close();
      prefs.close();
    }
  },
);
