import { z } from "zod";
import type { checkpoints } from "./checkpoint.ts";
import type { modelWriter } from "./editor.ts";
import { type Story, chapterOrder, references } from "./story.ts";

// The illustrator supplies flat colored shapes. No script, URLs, SVG markup,
// filters, text, free-form CSS or references from the model reach the browser.
const path = z
  .string()
  .max(1300)
  .refine((d) => {
    if (!/^M[MLHVQCZ0-9.,\s]+$/.test(d)) return false;
    const sizes: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, Q: 4, C: 6, Z: 0 };
    const segments = d.match(/[A-Z][^A-Z]*/g) ?? [];
    return (
      segments.length >= 2 &&
      segments.every((segment) => {
        const command = segment[0]!;
        const count = sizes[command]!;
        const values = segment
          .slice(1)
          .trim()
          .split(/[,\s]+/)
          .filter(Boolean);
        if (!count) return values.length === 0;
        return (
          values.length >= count &&
          values.length % count === 0 &&
          values.every(
            (v, i) =>
              Number.isFinite(Number(v)) &&
              Number(v) <= (command === "V" || (command !== "H" && i % 2 === 1) ? 180 : 400),
          )
        );
      })
    );
  }, "Use absolute path coordinates in the 400 by 180 illustration.");
const scene = z.strictObject({
  id: z.number().int().positive(),
  subject: z.string().min(2).max(80),
  colors: z.tuple([z.string().regex(/^#[a-f\d]{6}$/i), z.string().regex(/^#[a-f\d]{6}$/i)]),
  shapes: z
    .array(z.tuple([z.number().int().min(0).max(6), path]))
    .min(6)
    .max(36),
});
export type Scene = z.infer<typeof scene>;
const Artwork = z.object({ scenes: z.array(scene).length(chapterOrder.length + 4) });

export function chapters(s: Story) {
  const all = [...new Set(references(s))];
  const { insights, unseen, candid, advice } = s.reflections;
  return [
    { chapter: "beginning", ids: [s.opening.id], memory: [s.opening.context, s.opening.text] },
    {
      chapter: "interests",
      ids: s.topics.flatMap((t) => t.ids),
      memory: s.topics.map((t) => t.line),
    },
    {
      chapter: "project",
      ids: s.project.events.map((e) => e.id),
      memory: s.project.events.map((e) => e.text),
    },
    {
      chapter: "insights",
      ids: insights.flatMap((item) => item.ids),
      memory: insights.map((item) => item.body),
    },
    { chapter: "unseen", ids: unseen.ids, memory: unseen.body },
    { chapter: "candid", ids: candid.ids, memory: candid.body },
    { chapter: "advice", ids: advice.ids, memory: advice.body },
    {
      chapter: "letter",
      ids: [...new Set([s.closing.id, s.closing.returnId, ...s.project.events.map((e) => e.id)])],
      memory: [s.closing.text, s.closing.note],
    },
    {
      chapter: "numbers",
      ids: all,
      memory: "An arrangement of small objects from the story. No numerals.",
    },
    {
      chapter: "replay",
      ids: all,
      memory: "Return to the opening motif with something from the ending.",
    },
    ...s.project.events.map((event, i) => ({
      chapter: `project still ${i + 1}`,
      ids: [event.id],
      memory: [event.text, event.excerpt].filter(Boolean),
    })),
  ];
}

function signatureOf(item: Scene) {
  return JSON.stringify(item.shapes.map(([, d]) => d.replaceAll(/[\s,]/g, "")));
}

export function checkScenes(story: Story, raw: unknown): Scene[] {
  const parsed = Artwork.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `Check illustration format at ${parsed.error.issues
        .slice(0, 6)
        .map((i) => i.path.join("."))
        .join(", ")}`,
    );
  const allowed = chapters(story);
  const seen = new Set<string>();
  for (const [index, item] of parsed.data.scenes.entries()) {
    if (!allowed[index]!.ids.includes(item.id))
      throw new Error("Use a cited moment from the right chapter for each image.");
    const signature = signatureOf(item);
    if (seen.has(signature)) throw new Error("Draw a different scene for each chapter.");
    seen.add(signature);
  }
  return parsed.data.scenes;
}

export async function illustrate(
  story: Story,
  write: ReturnType<typeof modelWriter>,
  cache?: ReturnType<typeof checkpoints>,
) {
  const sections = chapters(story);
  const accepted = new Map<string, Scene>();
  const signatures = new Set<string>();
  const paint = async (batch: typeof sections, label: string) => {
    let correction: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const requested = batch.filter((entry) => !accepted.has(entry.chapter));
      if (!requested.length) return;
      if (pass) console.log(`stage Redrawing ${requested.length} of ${batch.length} illustrations`);
      const instruction = `Illustrate ${requested.length} distinct moments as panoramic cut-paper editorial illustrations. Use only things found in this story. For reflections choose a physical detail from the supporting memory, never a graphic of a judgment or prediction.
No people, names, logos, text, private locations or identifying details. Make objects recognizable, specific and beautifully observed.
The chapter chosen in preview will also be the image in Messages. Put the object in preview.alt in its center, clearly recognizable at small sizes. Let a prop change with time. Compose each image as a little environment with shadows, dimensional overlapping planes and highlights.
Stage a film. Open on the actual early object at large scale. Return to the same object changed in the replay. In the four project stills use one strong silhouette per frame, each legible at 100 pixels. Show a concrete change across these shots. No generic symbols for a topic. Draw literally, don't add objects based on wordplay.
Reply {"scenes":[{"id":1,"subject":"short description","colors":["#bd5541","#509db4"],"shapes":[{"ink":1,"path":"M50 160 Q200 145 350 160 Q200 175 50 160 Z"},{"ink":3,"path":"M120 60 H280 Q270 150 200 150 Q130 150 120 60 Z"}]}]}.
Return exactly ${requested.length} items in the supplied order. Choose the id for the main subject from each chapter's ids. For a collage use the id of one of the objects shown. Use two contrasting six-digit hex colors per scene appropriate to the objects.
Each scene is 400 wide by 180 high. Place the main subject across x=55 to 345, from y=10 to 160. Ground line y=155.
Keep subject to 80 characters. Use 12 to 20 shapes per chapter illustration, 8 to 12 per project still. Build depth with shadows, silhouettes, a light source, reflected light, edge highlights and fine engraved details. Group distant scenery first, then the main object and finally foreground details, in roughly equal groups. Avoid a solid rectangular frame around the scene. Each shape has an integer ink index and an absolute SVG path. 1 deep navy, 2 muted slate, 3 first chosen color, 4 second chosen color, 5 golden light, 6 warm white, 0 a thin navy stroke only.
Use uppercase M L H V Q C Z only. Begin every path with M. Every coordinate must fit inside the frame. Use no transforms or arcs.`;

      const result = await write(
        instruction,
        {
          chapters: requested,
          preview: requested.some((entry) => entry.chapter === story.preview.chapter)
            ? story.preview
            : undefined,
          alreadyIllustrated: [...accepted.values()].map((s) => s.subject),
          correction,
        },
        {
          label,
          schema: z.object({
            scenes: z
              .array(
                z
                  .object({
                    id: z.number().int(),
                    subject: z.string(),
                    colors: z.array(z.string()).length(2),
                    shapes: z.array(z.object({ ink: z.number().int(), path: z.string() })),
                  })
                  .transform((item) => ({
                    ...item,
                    shapes: item.shapes.map((s) => [s.ink, s.path]),
                  })),
              )
              .length(requested.length),
          }),
        },
      );
      const added = z
        .object({ scenes: z.array(z.unknown()).length(requested.length) })
        .parse(result).scenes;
      correction = [];
      for (const [i, { chapter, ids }] of requested.entries()) {
        const parsed = scene.safeParse(added[i]);
        if (!parsed.success) {
          const fields = parsed.error.issues
            .slice(0, 4)
            .map((issue) => issue.path.join("."))
            .join(", ");
          correction.push(
            `Redraw ${chapter}. Check ${fields}. Use 6 to 36 shapes, uppercase paths, x between 0 and 400, y between 0 and 180, and subject under 80 characters.`,
          );
          continue;
        }
        const item = parsed.data;
        if (!ids.includes(item.id)) {
          correction.push(`Choose a matching message id for ${chapter}.`);
          continue;
        }
        const signature = signatureOf(item);
        if (signatures.has(signature)) {
          correction.push(`Draw a different illustration for ${chapter}.`);
          continue;
        }
        accepted.set(chapter, item);
        signatures.add(signature);
      }
    }
    if (correction.length) throw new Error(`Illustration review failed. ${correction.join(" ")}`);
  };
  const batch = async (start: number, end: number, label: string) => {
    const items = sections.slice(start, end);
    const draw = () => {
      console.log(
        start === chapterOrder.length
          ? "stage Drawing the four project moments"
          : end === start + 1
            ? `stage Illustrating chapter ${end}`
            : `stage Illustrating chapters ${start + 1} to ${end}`,
      );
      return paint(items, label);
    };
    if (!cache) return draw();
    const previous = [...accepted.values()];
    const valid = z
      .array(scene)
      .length(items.length)
      .refine(
        (scenes) =>
          scenes.every((image, i) => items[i]!.ids.includes(image.id)) &&
          new Set([...previous, ...scenes].map(signatureOf)).size ===
            previous.length + items.length,
      );
    const images = await cache.step(
      `art${start}`,
      [items, story.preview, previous],
      (v) => valid.parse(v),
      async () => {
        await draw();
        return items.map((item) => accepted.get(item.chapter)!);
      },
    );
    for (const [i, image] of images.entries()) {
      accepted.set(items[i]!.chapter, image);
      signatures.add(signatureOf(image));
    }
  };
  for (let start = 0; start < chapterOrder.length; start += 3) {
    const end = Math.min(start + 3, chapterOrder.length);
    await batch(start, end, "chapter illustrations");
  }
  await batch(chapterOrder.length, sections.length, "project illustrations");
  return checkScenes(story, { scenes: sections.map((entry) => accepted.get(entry.chapter)) });
}
