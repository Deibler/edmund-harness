import type { JobHelper } from "@api/chat/types";

/** Where everyone stands in the drawing of a job: Edmund at the top, and under him who he sent off. */

export type Spot = {
  helper: JobHelper;
  /** In hundredths of the width. */
  x: number;
  /** Counted from the top. */
  row: number;
  /** Who it waits for. None: Edmund sent it off himself. */
  after: string[];
};

/** How far down one stands: under whoever it waits for, and one that waits for all, under all. */
function depths(helpers: readonly JobHelper[]): Map<string, number> {
  const byId = new Map(helpers.map((h) => [h.id, h]));
  const depth = (h: JobHelper, seen: ReadonlySet<string>): number => {
    const before = h.startsAfter ? byId.get(h.startsAfter) : undefined;
    // Two that wait for each other never start, and still have to be drawn.
    if (!before || seen.has(before.id)) return 0;
    return 1 + depth(before, new Set([...seen, before.id]));
  };
  const known = new Map(helpers.map((h) => [h.id, depth(h, new Set([h.id]))]));
  const last = Math.max(0, ...known.values()) + 1;
  for (const h of helpers) if (waitsForAll(h)) known.set(h.id, last);
  return known;
}

const waitsForAll = (h: JobHelper) => h.startsWhen !== null && h.startsAfter === null;

const evenly = (n: number) => Array.from({ length: n }, (_, i) => ((i + 0.5) * 100) / n);

/** The places between those of a full row, from the middle out. */
function between(n: number, across: number): number[] {
  const first = Math.floor((across - 1 - n) / 2) + 1;
  return Array.from({ length: n }, (_, i) => ((first + i) * 100) / across);
}

/** Cut into rows. Each second one stands in the gaps of the one before, so a line to it crosses nobody. */
function rowsOf(level: readonly JobHelper[], across: number): Array<[JobHelper, number][]> {
  const rows: Array<[JobHelper, number][]> = [];
  for (let from = 0; from < level.length; ) {
    const gaps = rows.length % 2 === 1;
    const row = level.slice(from, from + (gaps ? across - 1 : across));
    const xs = gaps ? between(row.length, across) : evenly(row.length);
    rows.push(row.map((h, i) => [h, xs[i]!]));
    from += row.length;
  }
  return rows;
}

/** Each right under the one it waits for, where that leaves room between them. */
function under(
  row: [JobHelper, number][],
  above: readonly Spot[],
  across: number,
): [JobHelper, number][] {
  const own = row
    .map(([h, x]): [JobHelper, number] => [
      h,
      above.find((s) => s.helper.id === h.startsAfter)?.x ?? (waitsForAll(h) ? 50 : x),
    ])
    .sort((a, b) => a[1] - b[1]);
  const apart = own.every(([, x], i) => i === 0 || x - own[i - 1]![1] >= 100 / across - 0.1);
  return apart ? own : row;
}

export function sceneOf(
  helpers: readonly JobHelper[],
  /** How many fit beside each other. */
  across: number,
): { spots: Spot[]; rows: number } {
  const depth = depths(helpers);
  const spots: Spot[] = [];
  let above: Spot[] = [];
  let count = 0;
  for (let d = 0; d <= Math.max(0, ...depth.values()); d++) {
    const here: Spot[] = [];
    for (const row of rowsOf(
      helpers.filter((h) => depth.get(h.id) === d),
      across,
    )) {
      for (const [helper, x] of d === 0 ? row : under(row, above, across)) {
        const after = waitsForAll(helper)
          ? above.map((s) => s.helper.id)
          : helper.startsAfter
            ? [helper.startsAfter]
            : [];
        here.push({ helper, x, row: count, after });
      }
      count++;
    }
    spots.push(...here);
    if (here.length > 0) above = here;
  }
  return { spots, rows: count };
}
