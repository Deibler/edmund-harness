import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { Config } from "../../src/config/config.ts";
import { PageChecker } from "../../src/ideation/page-check.ts";
import { IdeationStore } from "../../src/ideation/store.ts";
import { initRegistryFromConfig } from "../../src/integrations/registry.ts";
import { sandboxDir } from "../../src/persona/sandbox.ts";
import { isGroupSession } from "../../src/sessions/key.ts";
import { easternDate } from "../../src/util/clock.ts";
import { savedStudy, studyCutoff } from "./src/checkpoint.ts";
import { collect } from "./src/collect.ts";
import { type ApprovalTiming, queue } from "./src/delivery.ts";
import { critique, modelWriter, reviewForDelivery } from "./src/editor.ts";
import { produce } from "./src/production.ts";
import {
  type Frame,
  type Theme,
  linkText,
  operatorPage,
  render,
  themes,
  withPlaybackCheck,
} from "./src/render.ts";
import { checkScenes, illustrate } from "./src/scenes.ts";
import { Story, type Year, references, validate } from "./src/story.ts";

const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const write = (path: string, value: unknown) =>
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2), {
    mode: 0o600,
  });

// Manually chosen images are separate from generated prose. A model cannot
// supply filenames. Only allow JPEGs inside this person's own project tree.
function frames(dir: string, key: string): Frame[] {
  const file = join(dir, "frames.json");
  if (!existsSync(file)) return [];
  const choices = z
    .array(z.object({ path: z.string(), description: z.string().min(1).max(64) }))
    .max(3)
    .parse(read(file));
  const root = realpathSync(sandboxDir(key));
  return choices.map(({ path, description }) => {
    const abs = realpathSync(resolve(root, path));
    if (
      !abs.startsWith(root + sep) ||
      !/(\.jpg|\.jpeg)$/i.test(path) ||
      statSync(abs).size > 650000
    )
      throw new Error("Check project image size and location.");
    const bytes = readFileSync(abs);
    if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.includes(Buffer.from("Exif\0\0")))
      throw new Error("Use a JPEG without EXIF metadata.");
    return { description, source: bytes.toString("base64") };
  });
}

export type Operation = { includeOther?: boolean; resume?: boolean } & (
  | { action: "draft" | "preview" }
  | { action: "review"; keepArtwork?: boolean }
  | { action: "auto"; theme: Theme; when: "direct" | "reply" }
  | { action: "queue"; approval: string; theme: Theme; when: ApprovalTiming }
);
const Review = z.object({
  editor: z.enum(["manual", "model"]),
  until: z.number(),
  recipient: z.string(),
  versions: z.record(z.string(), z.string()),
});
const digestFor = (data: Year, story: Story, html: string, image?: Buffer, icon?: Buffer) => {
  const ids = new Set(references(story));
  const evidence = data.lines.filter((m) => ids.has(m.id));
  return digest([
    data.sessionKey,
    data.audience,
    data.year,
    data.until,
    story,
    evidence,
    linkText(story, data.year, isGroupSession(data.sessionKey)),
    icon ? createHash("sha256").update(icon).digest("hex") : null,
    image ? createHash("sha256").update(image).digest("hex") : null,
    html,
  ]).slice(0, 16);
};

export async function wrapped(
  config: Config,
  handle: string,
  year: number,
  dir: string,
  op: Operation,
  writer?: ReturnType<typeof modelWriter>,
) {
  if (!initRegistryFromConfig(config).get("wrapped")?.manifest.enabled)
    throw new Error("Wrapped is disabled.");
  const now = Date.now();
  const storyFile = join(dir, "story.json");
  const proof = join(dir, "review.json");
  const generating = op.action === "draft" || op.action === "auto";
  if (
    generating &&
    (existsSync(proof) || (existsSync(storyFile) && !existsSync(join(dir, ".workflow"))))
  )
    throw new Error("This run already has a story. Use a new directory.");
  const resume = generating && (op.resume || !!savedStudy(dir));
  const data = collect(
    config,
    handle,
    year,
    now,
    generating,
    op.includeOther,
    resume ? studyCutoff(dir) : undefined,
  );
  const recipient = digest([data.sessionKey, year]);
  const hasReview = existsSync(proof);
  if (hasReview && Review.parse(read(proof)).recipient !== recipient)
    throw new Error("Use a separate directory for each person and year.");
  const editor = writer ?? modelWriter(config, data.sessionKey);
  let research: Awaited<ReturnType<typeof produce>>["research"] | undefined;
  if (generating) {
    if (op.action === "auto" && existsSync(dir) && existsSync(join(dir, "frames.json")))
      throw new Error("Custom photos require manual review.");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "direction.txt");
    const direction = existsSync(file) ? readFileSync(file, "utf8").slice(0, 400) : "";
    const result = await produce(
      data,
      config,
      dir,
      direction,
      op.action === "auto",
      editor,
      writer,
      resume,
    );
    research = result.research;
    write(storyFile, result.story);
    write(join(dir, "scenes.json"), { scenes: result.images });
  }
  const story = Story.parse(read(storyFile));
  if (op.action === "review") {
    console.log("stage Checking the story against their messages");
    await critique(data, story, editor);
  }
  if (op.action === "queue") {
    const receipt = Review.parse(read(proof));
    if (receipt.editor !== "model")
      throw new Error("Run the independent story review before approving a preview.");
    if (receipt.until > data.until) throw new Error("Invalid review cutoff.");
    data.until = receipt.until;
    data.lines = data.lines.filter((l) => l.at <= receipt.until);
  }
  const page = validate(data, story);
  const selected = frames(dir, data.sessionKey);
  const artFile = join(dir, "scenes.json");
  if (op.action === "review" && op.keepArtwork) {
    console.log("stage Rechecking the existing illustrations against the story");
    await reviewForDelivery(data, story, checkScenes(story, read(artFile)), editor);
  } else if (op.action === "review") {
    console.log("stage Illustrating ten chapters and four project scenes");
    write(artFile, { scenes: await illustrate(story, editor) });
  }
  const scenes =
    op.action === "preview" && !existsSync(artFile) ? [] : checkScenes(story, read(artFile));
  let autoVersion = "";
  const checker = await PageChecker.launch();
  try {
    if (op.action === "queue") {
      const file = join(dir, `${op.theme}.html`);
      const html = render(page, op.theme, selected, scenes);
      const image = readFileSync(join(dir, `${op.theme}.jpg`));
      const icon = readFileSync(join(dir, `${op.theme}.png`));
      const code = digestFor(data, story, html, image, icon);
      if (
        !Object.hasOwn(themes, op.theme) ||
        !["reply", "direct", "now"].includes(op.when) ||
        code !== op.approval ||
        Review.parse(read(proof)).versions[op.theme] !== code ||
        html !== readFileSync(file, "utf8")
      )
        throw new Error("Preview this exact page and approve the selected edition.");
      const store = new IdeationStore(config.paths.data_dir);
      try {
        const at = await queue({
          data,
          story,
          config,
          store,
          now: Date.now(),
          html,
          file,
          image,
          icon,
          check: (h) => checker.check(h, { layout: "wrapped" }),
          when: op.when,
        });
        return at ? `Queued for ${new Date(at).toISOString()}` : "Waiting for a natural opening.";
      } finally {
        store.close();
      }
    }
    console.log("stage Testing all three designs on a phone-sized screen");
    const versions: Record<string, string> = {};
    const previews = new Map<string, string>();
    for (const key of Object.keys(themes) as Theme[]) {
      const html = render(page, key, selected, scenes);
      if (Buffer.byteLength(html) > 995000)
        throw new Error("The recap exceeds the Messages size limit. Use smaller project images.");
      const check = await checker.check(
        scenes.length ? withPlaybackCheck(html, story.preview) : html,
        {
          settleMs: 450,
          layout: "wrapped",
          captureCanvasId: scenes.length ? "link-card" : undefined,
        },
      );
      if (!check.ok) throw new Error(`${key} — ${check.problems.join("\n")}`);
      previews.set(key, html);
      if (scenes.length) {
        if (!check.canvasJpeg || !check.canvasIcon)
          throw new Error("Missing artwork for the Messages preview.");
        const info = await new Bun.Image(check.canvasJpeg).metadata();
        if (info.width !== 1200 || info.height !== 630 || info.format !== "jpeg")
          throw new Error("Check the Messages preview dimensions.");
        writeFileSync(join(dir, `${key}.png`), check.canvasIcon, { mode: 0o600 });
        writeFileSync(join(dir, `${key}.jpg`), check.canvasJpeg, { mode: 0o600 });
      }
      versions[key] = digestFor(data, story, html, check.canvasJpeg, check.canvasIcon);
    }
    for (const [key, html] of previews) write(join(dir, `${key}.html`), html);
    write(
      join(dir, "index.html"),
      operatorPage(page, story, data.recentDays, config.announcements.window_days, !!scenes.length),
    );
    write(proof, {
      until: data.until,
      recipient,
      versions,
      editor: op.action === "preview" ? "manual" : "model",
      months: [
        ...new Set(
          data.lines
            .filter((l) => references(story).includes(l.id))
            .map((l) => easternDate(new Date(l.at)).slice(0, 7)),
        ),
      ],
      research,
      activeDays: page.days,
      verifiedSources: new Set(references(story)).size,
      historyDays: data.recentDays,
      next: "Review the exact recipient page, images, quotes and invitation before choosing a delivery mode.",
    });
    rmSync(join(dir, ".workflow"), { recursive: true, force: true });
    if (op.action !== "auto") return `Local review ready at ${join(dir, "index.html")}`;
    autoVersion = versions[op.theme]!;
  } finally {
    await checker.close();
  }
  // Reopen the source before handing off. This catches edits, opt-outs and
  // changes to group membership that happened while the model was writing.
  console.log("stage Rechecking the audience and queuing delivery");
  return wrapped(config, handle, year, dir, {
    action: "queue",
    theme: op.theme,
    when: op.when,
    approval: autoVersion,
    includeOther: op.includeOther,
  });
}
