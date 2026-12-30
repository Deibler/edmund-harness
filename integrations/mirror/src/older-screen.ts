/**
 * What to send a screen that cannot draw `blocks`.
 *
 * A screen rejects a whole frame holding a component it does not know. The
 * revision it missed then makes it reject what follows, and the snapshot sent
 * to repair that holds the same card, so the glass stops changing. Such a
 * screen gets the card's words and numbers as the nearest kind it does know.
 */
import type { Block } from "./blocks.ts";
import type { AgentFrame, MirrorContent } from "./protocol.ts";

type Line = { text: string; meta?: string };
type Value = string | number;
/** Every field a drawn piece can carry, under the names `blocks.ts` gives them. */
type Fields = {
  text: string;
  value: Value;
  unit?: string;
  label?: string;
  fact?: string;
  caption?: string;
  figure?: string;
  max: number;
  current: number;
  labels?: string[];
  values: number[];
  month: string;
  marks: { day?: number; label?: string }[];
  bars: { label: string; value: number; display?: string }[];
  hours: { time: string; temp: number }[];
  events: { start: string; end?: string; label: string }[];
  src: string;
  alt: string;
  treatment?: "photo" | "chart";
};

/** An old list holds this many rows. */
const MAX_ROWS = 10;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const withUnit = (value: unknown, unit: unknown): string =>
  unit ? `${value}${/^[°%]/.test(String(unit)) ? "" : " "}${unit}` : String(value);

const line = (text: unknown, meta?: unknown): Line => ({
  text: String(text),
  ...(meta === undefined ? {} : { meta: String(meta) }),
});

/** The rows one drawn piece comes to. A rule or a bare icon says nothing. */
function lines(piece: Block): Line[] {
  // The pieces were validated on the way in; each case reads its own fields.
  const p = piece as unknown as Fields;
  switch (piece.type) {
    case "row":
    case "column":
      return (piece.children ?? []).flatMap(lines);
    case "text":
      return [line(p.text)];
    case "figure": {
      const figure = withUnit(p.value, p.unit);
      return [p.label ? line(p.label, figure) : line(figure)];
    }
    case "item":
      return [line(p.text, p.fact)];
    case "icon":
      return p.label ? [line(p.label)] : [];
    case "image":
      return p.caption ? [line(p.caption)] : [];
    case "bar":
      return [line(p.label ?? "Progress", p.fact ?? `${p.value}%`)];
    case "ring":
      return [line(p.label ?? "Progress", p.figure ?? `${p.value} of ${p.max}`)];
    case "steps":
      return [line(p.labels?.[p.current], `step ${p.current + 1} of ${p.labels?.length}`)];
    case "columns":
      return p.bars.map((bar) => line(bar.label, bar.display ?? withUnit(bar.value, p.unit)));
    case "series": {
      const span = `${p.values[0]} to ${withUnit(p.values.at(-1), p.unit)}`;
      return [line(p.labels ? `${p.labels[0]} to ${p.labels.at(-1)}` : "Trend", span)];
    }
    case "month": {
      const [year, month] = p.month.split("-");
      const days = p.marks.map((mark) => mark.day).join(", ");
      return [line(`${MONTHS[Number(month) - 1]} ${year}`, days || undefined)];
    }
    case "map":
      return p.marks.flatMap((mark) => (mark.label ? [line(mark.label)] : []));
    case "hours":
      return p.hours.map((hour) => line(hour.time, `${hour.temp}°`));
    case "timeline":
      return p.events.map((event) =>
        line(event.label, event.end ? `${event.start} to ${event.end}` : event.start),
      );
    default:
      return [];
  }
}

function findImage(pieces: Block[]): Block | undefined {
  for (const piece of pieces) {
    const found = piece.type === "image" ? piece : findImage(piece.children ?? []);
    if (found) return found;
  }
  return undefined;
}

/** The same item as an old screen's nearest kind; anything else is unchanged. */
export function contentForOlderScreen(content: MirrorContent): MirrorContent {
  if (content.component !== "blocks") return content;
  const { title, children } = content.props as { title?: string; children: Block[] };
  const rows = children.flatMap(lines);
  const heading = title ? { title } : {};
  const image = findImage(children) as unknown as Fields | undefined;
  if (image && rows.length <= 1) {
    const caption = title ?? rows[0]?.text;
    return {
      ...content,
      component: "image_card",
      props: {
        src: image.src,
        alt: image.alt,
        ...(caption ? { caption } : {}),
        fit: "contain",
        treatment: image.treatment ?? "photo",
      },
    };
  }
  if (rows.length <= 1) {
    const only = rows[0] ? [rows[0].text, rows[0].meta].filter(Boolean).join(": ") : undefined;
    return {
      ...content,
      component: "text_block",
      props: { ...heading, text: only ?? "This needs the newer screen.", tone: "default" },
    };
  }
  const items =
    rows.length > MAX_ROWS
      ? [...rows.slice(0, MAX_ROWS - 1), line(`${rows.length - MAX_ROWS + 1} more`)]
      : rows;
  return { ...content, component: "list_card", props: { ...heading, items, numbered: false } };
}

export function frameForOlderScreen(frame: AgentFrame): AgentFrame {
  if (frame.type === "content_upsert") {
    return { ...frame, content: contentForOlderScreen(frame.content) };
  }
  if (frame.type === "snapshot") {
    return { ...frame, contents: frame.contents.map(contentForOlderScreen) };
  }
  return frame;
}
