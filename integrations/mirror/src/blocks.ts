import { z } from "zod";

/**
 * `blocks`: one flexible widget assembled from safe, drawn pieces.
 *
 * The fixed components answer "which card is this". This one answers "what
 * would I draw": the model picks pieces and gives them real numbers; the
 * screen draws them in its own type, colours and spacing. There is no way to
 * say a colour, a size in pixels, a class, a style or a line of markup. Every
 * piece is a strict object, so an unknown key is refused rather than dropped.
 *
 * Validation is hand-walked (not a recursive zod union) so the published tool
 * schema stays one short description instead of every piece repeated at every
 * depth.
 */
export const BLOCK_LIMITS = {
  /** Root children are depth 1; a row in a column in a row is as far as it goes. */
  depth: 3,
  pieces: 40,
  images: 8,
  /** Hard ceiling on words. The aim is 12; the tool says so past that. */
  words: 30,
  aimWords: 12,
  bytes: 8 * 1024,
} as const;

const tone = z.enum(["default", "muted", "accent", "success", "warning"]).optional();
const str = (max: number) =>
  z.preprocess(
    (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : v),
    z.string().trim().min(1).max(max),
  );
const label = str(32).optional();
const src = z
  .string()
  .trim()
  .max(2_048)
  .refine(
    (v) =>
      v.startsWith("/asset/") ||
      /^http:\/\/(127\.0\.0\.1|localhost):\d+\/asset\//.test(v) ||
      /^https:\/\/[^\s]+$/i.test(v),
    "src must be an HTTPS URL or a mirror asset URL from push_mirror_asset",
  );
const finite = z.number().finite();
const clockTime = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'time must be 24-hour "HH:MM"');
export const ICONS = [
  "sun",
  "cloud",
  "rain",
  "snow",
  "storm",
  "fog",
  "wind",
  "moon",
  "box",
  "truck",
  "home",
  "check",
] as const;

const leaf = {
  text: z.strictObject({
    type: z.literal("text"),
    text: str(120),
    size: z.enum(["title", "body", "meta", "label"]).optional(),
    tone,
  }),
  figure: z.strictObject({
    type: z.literal("figure"),
    value: str(10),
    unit: str(8).optional(),
    label,
    size: z.enum(["hero", "display", "title"]).optional(),
    tone,
  }),
  icon: z.strictObject({
    type: z.literal("icon"),
    name: z.enum(ICONS),
    size: z.enum(["small", "large", "huge"]).optional(),
    label,
    tone,
  }),
  image: z.strictObject({
    type: z.literal("image"),
    src,
    alt: str(120),
    caption: label,
    height: z.enum(["small", "medium", "large"]).optional(),
    treatment: z.enum(["photo", "chart"]).optional(),
  }),
  item: z.strictObject({
    type: z.literal("item"),
    text: str(60),
    fact: str(20).optional(),
    tone,
  }),
  bar: z.strictObject({
    type: z.literal("bar"),
    value: finite.min(0).max(100),
    label,
    fact: str(20).optional(),
    tone,
  }),
  divider: z.strictObject({ type: z.literal("divider") }),
  steps: z
    .strictObject({
      type: z.literal("steps"),
      labels: z.array(str(16)).min(2).max(5),
      current: z.number().int().min(0),
      tone,
    })
    .refine((v) => v.current < v.labels.length, "current must index one of the labels"),
  columns: z.strictObject({
    type: z.literal("columns"),
    bars: z
      .array(
        z.strictObject({
          label: str(16),
          value: finite.min(0),
          display: str(10).optional(),
          tone,
        }),
      )
      .min(2)
      .max(12),
    unit: str(8).optional(),
  }),
  series: z.strictObject({
    type: z.literal("series"),
    values: z.array(finite).min(2).max(48),
    /** Spread evenly under the line, first to last. */
    labels: z.array(str(10)).min(2).max(6).optional(),
    style: z.enum(["line", "area"]).optional(),
    unit: str(8).optional(),
    tone,
  }),
  ring: z
    .strictObject({
      type: z.literal("ring"),
      value: finite.min(0),
      max: finite.positive(),
      /** The number read inside the ring; the ring shows value/max. */
      figure: str(6).optional(),
      label,
      size: z.enum(["small", "large"]).optional(),
      tone,
    })
    .refine((v) => v.value <= v.max, "value cannot exceed max"),
  month: z.strictObject({
    type: z.literal("month"),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month like "2026-12"'),
    marks: z
      .array(
        z.strictObject({
          day: z.number().int().min(1).max(31),
          /** Drawn on the day: what happened, when there is no photo. */
          src: src.optional(),
          alt: str(60).optional(),
          tone,
        }),
      )
      .max(31),
    today: z.number().int().min(1).max(31).optional(),
  }),
  map: z.strictObject({
    type: z.literal("map"),
    marks: z
      .array(
        z.strictObject({
          lat: finite.min(-85).max(85),
          lng: finite.min(-180).max(180),
          label,
          tone,
        }),
      )
      .min(1)
      .max(4),
    /** Degrees of longitude across. 30 frames a country, 100 a continent. */
    span: finite.min(8).max(360).optional(),
  }),
  hours: z.strictObject({
    type: z.literal("hours"),
    hours: z
      .array(
        z.strictObject({
          time: str(6),
          icon: z.enum(ICONS),
          temp: finite.min(-80).max(140),
          chance: finite.min(0).max(100).optional(),
        }),
      )
      .min(2)
      .max(8),
  }),
  timeline: z.strictObject({
    type: z.literal("timeline"),
    events: z
      .array(
        z.strictObject({
          start: clockTime,
          end: clockTime.optional(),
          label: str(32),
          tone,
        }),
      )
      .min(1)
      .max(6),
  }),
} as const;

export const BLOCK_TYPES = ["row", "column", ...Object.keys(leaf)] as string[];

export type Block = { type: string; children?: Block[]; [key: string]: unknown };

type Issue = { path: (string | number)[]; message: string };

/** Every word the piece puts on the glass. Numbers and units are not words. */
export function countWords(node: unknown): number {
  if (Array.isArray(node)) return node.reduce<number>((n, v) => n + countWords(v), 0);
  if (typeof node === "string") {
    return node.split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w)).length;
  }
  if (!node || typeof node !== "object") return 0;
  let n = 0;
  for (const [key, value] of Object.entries(node)) {
    if (
      [
        "type",
        "src",
        "alt",
        "tone",
        "size",
        "height",
        "treatment",
        "name",
        "icon",
        "style",
        "month",
      ].includes(key)
    ) {
      continue;
    }
    n += countWords(value);
  }
  return n;
}

function walk(
  raw: unknown,
  depth: number,
  path: (string | number)[],
  tally: { pieces: number; images: number; issues: Issue[] },
): Block | null {
  const fail = (message: string, more: (string | number)[] = []) => {
    tally.issues.push({ path: [...path, ...more], message });
    return null;
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("each piece is an object");
  const node = raw as Record<string, unknown>;
  tally.pieces += 1;
  if (tally.pieces > BLOCK_LIMITS.pieces) return fail(`more than ${BLOCK_LIMITS.pieces} pieces`);

  if (node.type === "row" || node.type === "column") {
    const extra = Object.keys(node).filter((k) => k !== "type" && k !== "children");
    if (extra.length) return fail(`${node.type} takes only children, not ${extra.join(", ")}`);
    if (depth >= BLOCK_LIMITS.depth) {
      return fail(`rows and columns nest at most ${BLOCK_LIMITS.depth - 1} deep`);
    }
    const kids = node.children;
    if (!Array.isArray(kids) || kids.length === 0) return fail(`${node.type} needs children`);
    const max = node.type === "row" ? 4 : 12;
    if (kids.length > max) return fail(`a ${node.type} holds at most ${max} pieces`);
    const children = kids.map((kid, i) => walk(kid, depth + 1, [...path, "children", i], tally));
    return { type: node.type, children: children.filter((c): c is Block => c !== null) };
  }

  const schema = leaf[node.type as keyof typeof leaf];
  if (!Object.hasOwn(leaf, String(node.type)) || !schema) {
    return fail(`unknown piece type; use one of ${BLOCK_TYPES.join(", ")}`, ["type"]);
  }
  const parsed = schema.safeParse(node);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 3)) {
      tally.issues.push({
        path: [...path, ...(issue.path as (string | number)[])],
        message: issue.message,
      });
    }
    return null;
  }
  if (node.type === "image") tally.images += 1;
  if (node.type === "month") {
    tally.images += ((node.marks as { src?: unknown }[]) ?? []).filter((m) => m.src).length;
  }
  return parsed.data as Block;
}

export const BLOCKS_GUIDE = [
  "Drawn pieces, each {type, ...}:",
  "row{children≤4} column{children≤12} (2 levels of nesting);",
  "figure{value,unit?,label?,size:hero|display|title} text{text,size:title|body|meta|label}",
  "item{text,fact?} icon{name,size?,label?} image{src,alt,caption?,height?,treatment?} divider{}",
  "columns{bars:[{label,value,display?}],unit?} series{values,labels?,style:line|area,unit?}",
  "bar{value 0-100,label?,fact?} steps{labels,current} ring{value,max,figure?,label?}",
  'month{month:"YYYY-MM",marks:[{day,src?,alt?,tone?}],today?} map{marks:[{lat,lng,label?}],span?}',
  'hours{hours:[{time,icon,temp,chance?}]} timeline{events:[{start:"HH:MM",end?,label}]}',
  `icons: ${ICONS.join(" ")}. tone?: default|muted|accent|success|warning.`,
].join(" ");

export const BlocksPropsSchema = z
  .object({
    title: str(40).optional(),
    children: z.array(z.record(z.string(), z.unknown())).min(1).max(12).describe(BLOCKS_GUIDE),
  })
  .transform((value, ctx) => {
    const tally = { pieces: 0, images: 0, issues: [] as Issue[] };
    const children = value.children.map((kid, i) => walk(kid, 1, ["children", i], tally));
    if (tally.images > BLOCK_LIMITS.images) {
      tally.issues.push({ path: ["children"], message: `at most ${BLOCK_LIMITS.images} images` });
    }
    const words = countWords([value.title ?? "", value.children]);
    if (words > BLOCK_LIMITS.words) {
      tally.issues.push({
        path: ["children"],
        message: `${words} words; a widget is read by its picture (aim ${BLOCK_LIMITS.aimWords}, never more than ${BLOCK_LIMITS.words}). Draw it, or leave things out.`,
      });
    }
    if (Buffer.byteLength(JSON.stringify(value)) > BLOCK_LIMITS.bytes) {
      tally.issues.push({ path: ["children"], message: "too much content for one widget" });
    }
    if (tally.issues.length) {
      for (const issue of tally.issues.slice(0, 5)) {
        ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
      return z.NEVER;
    }
    return {
      ...(value.title ? { title: value.title } : {}),
      children: children as Block[],
    };
  });
