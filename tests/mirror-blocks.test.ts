import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BLOCK_LIMITS, countWords } from "../integrations/mirror/src/blocks.ts";
import { UpdateInput } from "../integrations/mirror/src/content-input.ts";
import { MirrorComponentSpecSchema } from "../integrations/mirror/src/protocol.ts";
import { zodToJsonSchema } from "../src/mcp/zod-to-json.ts";

const blocks = (children: unknown[], title?: string) =>
  MirrorComponentSpecSchema.safeParse({
    component: "blocks",
    props: { ...(title ? { title } : {}), children },
  });
const reason = (result: ReturnType<typeof blocks>) =>
  result.success ? "" : result.error.issues.map((i) => i.message).join("; ");
const figure = { type: "figure", value: "8" };

describe("blocks: what it accepts", () => {
  test("the screens it was built for", () => {
    for (const children of [
      [{ type: "month", month: "2026-12", today: 29, marks: [{ day: 2 }] }],
      [
        {
          type: "hours",
          hours: [
            { time: "10p", icon: "rain", temp: 38, chance: 71 },
            { time: "11p", icon: "snow", temp: 36 },
          ],
        },
      ],
      [{ type: "row", children: [{ type: "ring", value: 3, max: 5, figure: "3/5" }, figure] }],
      [{ type: "steps", labels: ["Ordered", "Here"], current: 0 }],
      [
        {
          type: "columns",
          bars: [
            { label: "2026", value: 5.75 },
            { label: "usual", value: 2.97 },
          ],
        },
      ],
      [{ type: "timeline", events: [{ start: "09:00", end: "09:30", label: "Standup" }] }],
      [{ type: "map", marks: [{ lat: 21.9, lng: -79.5, label: "Cuba" }], span: 45 }],
      [
        { type: "series", values: [1, 2, 3], style: "area" },
        { type: "bar", value: 40 },
        { type: "divider" },
      ],
    ]) {
      expect(reason(blocks(children))).toBe("");
    }
  });

  test("a number where text is wanted, as everywhere else on the mirror", () => {
    const parsed = blocks([{ type: "figure", value: 38 }]);
    expect(
      parsed.success && (parsed.data.props as { children: { value: string }[] }).children[0]!.value,
    ).toBe("38");
  });

  test("parsing what was parsed changes nothing, so stored frames replay", () => {
    const first = blocks([figure], "Rain");
    expect(first.success).toBe(true);
    expect(MirrorComponentSpecSchema.parse(first.data)).toEqual(first.data!);
  });
});

describe("blocks: what it refuses", () => {
  test("any way of saying a colour, a style or markup", () => {
    for (const extra of [{ color: "#f00" }, { style: "x" }, { className: "y" }, { html: "<b>" }]) {
      expect(blocks([{ ...figure, ...extra }]).success).toBe(false);
      expect(blocks([{ type: "row", children: [figure], ...extra }]).success).toBe(false);
    }
    expect(blocks([{ type: "html", html: "<script>" }]).success).toBe(false);
    expect(blocks([{ type: "figure", value: "8", tone: "#ff0000" }]).success).toBe(false);
    expect(blocks([{ type: "toString" }]).success).toBe(false);
  });

  test("line drawings of food, which the household turned down", () => {
    expect(blocks([{ type: "icon", name: "fish" }]).success).toBe(false);
    expect(
      blocks([{ type: "month", month: "2026-12", marks: [{ day: 2, icon: "sun" }] }]).success,
    ).toBe(false);
  });

  test("picture sources that are not HTTPS or the mirror's own assets", () => {
    for (const src of [
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "file:///etc/passwd",
      "http://example.com/a.png",
    ]) {
      expect(blocks([{ type: "image", src, alt: "x" }]).success).toBe(false);
    }
  });

  test("too deep, too many, too wordy", () => {
    const deep = {
      type: "row",
      children: [{ type: "column", children: [{ type: "row", children: [figure] }] }],
    };
    expect(reason(blocks([deep]))).toContain("nest");
    const column = { type: "column", children: Array(12).fill(figure) };
    expect(reason(blocks(Array(4).fill(column)))).toContain(`${BLOCK_LIMITS.pieces} pieces`);
    expect(reason(blocks([{ type: "row", children: Array(5).fill(figure) }]))).toContain(
      "at most 4",
    );
    expect(blocks(Array(13).fill(figure)).success).toBe(false);
    const image = { type: "image", src: "https://example.com/a.png", alt: "x" };
    expect(reason(blocks([{ type: "column", children: Array(9).fill(image) }]))).toContain(
      "images",
    );
    const wordy = { type: "text", text: "word ".repeat(16).trim() };
    expect(reason(blocks([wordy, wordy]))).toContain("read by its picture");
  });

  test("words are words, not numbers or file names", () => {
    expect(
      countWords([
        { type: "image", src: "https://a/b.png", alt: "many many words", caption: "Tilapia" },
        { type: "figure", value: "5.75", unit: '"' },
      ]),
    ).toBe(1);
  });
});

test("the published tool schema names blocks and stays a usable object", () => {
  const schema = zodToJsonSchema(UpdateInput) as unknown as {
    properties: { component: { enum: string[] } };
  };
  expect(schema.properties.component.enum).toContain("blocks");
  expect(JSON.stringify(schema)).toContain("hours{hours:");
});

test("every example in the mirror skill is accepted as written", () => {
  const skill = readFileSync(new URL("../skills/mirror/SKILL.md", import.meta.url), "utf8");
  const examples = [...skill.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  expect(examples.length).toBeGreaterThanOrEqual(3);
  for (const example of examples) {
    const parsed = MirrorComponentSpecSchema.safeParse(JSON.parse(example));
    expect(parsed.error?.issues ?? []).toEqual([]);
  }
});
