/**
 * Standing rules: principles that left the list for room, not for being wrong.
 *
 * The operating principles are capped at ten, and until 2026-12-14 the
 * consolidator answered with the whole list and the section was replaced with
 * it. A rule that was not in the answer was gone: not in the file, not in
 * the archive, and so not in recall. Of the ten rules one person's file held
 * on 2026-11-29, three had no trace anywhere two weeks later (a memory limit
 * for heavy jobs, a check before a print approval, a display preference), and
 * nothing on record had contradicted any of them. Capability bought once was
 * being paid for again.
 *
 * So a rule leaves the list in one of two ways, and the pass has to say
 * which. Contradicted: something on record shows it is wrong, and it is
 * dropped. Displaced: it is still true and a rule that matters more took its
 * slot, and it comes here. A rule the pass does not account for at all is
 * treated as displaced (`reconcile` in consolidate.ts), so the default for a
 * forgetful pass is that nothing is lost.
 *
 * The section sits under the principles, newest arrival first, and the
 * prompt's copy reads it from the top (`src/model/subject.ts`). It is
 * bounded: past MAX_STANDING the oldest arrivals move to the archive.
 */
import { MAX_EVIDENCE_SHOWN, type Principle } from "./principles.ts";

const STANDING_HEADING = "## Standing Rules";
export const MAX_STANDING = 20;

const NOTE =
  "_(Rules that left the list above to make room, not because they stopped being true. Still in force.)_";

export type StandingRule = Principle & {
  /** The day it left the principles. */
  since: string;
};

export function standingLine(r: StandingRule): string {
  const dates = [...r.evidence].sort().slice(-MAX_EVIDENCE_SHOWN);
  const ev = dates.length ? `${dates.join(", ")}; ` : "";
  return `- ${r.rule.trim()} _(${ev}standing since ${r.since})_`;
}

export function readStanding(body: string): StandingRule[] {
  const out: StandingRule[] = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (/^##\s/.test(line)) {
      inside = line.trim() === STANDING_HEADING;
      continue;
    }
    if (!inside) continue;
    const m = line.match(/^-\s+(.*?)\s*_\((?:([^;)]*);\s*)?standing since (\d{4}-\d{2}-\d{2})\)_\s*$/);
    if (!m || !m[1]) continue;
    out.push({
      rule: m[1].trim(),
      evidence: (m[2] ?? "")
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean),
      since: m[3]!,
    });
  }
  return out;
}

/**
 * The body with its standing rules replaced by `rules` (none removes the
 * section). A new section goes under the settled entries when there are
 * any, else under the principles, else above the first section.
 */
export function withStanding(body: string, rules: StandingRule[]): string {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim() === STANDING_HEADING);
  const section = rules.length > 0 ? [STANDING_HEADING, NOTE, "", ...rules.map(standingLine)] : [];
  if (start !== -1) {
    let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
    if (end === -1) end = lines.length;
    const before = lines.slice(0, start);
    const after = lines.slice(end);
    if (section.length === 0) return [...before, ...after].join("\n");
    return [...before, ...section, "", ...after].join("\n");
  }
  if (section.length === 0) return body;
  const headingAt = (h: string) => lines.findIndex((l) => l.trim() === h);
  const anchor = headingAt("## Settled") !== -1 ? headingAt("## Settled") : headingAt("## Operating Principles");
  let at = lines.findIndex((l, i) => i > anchor && /^##\s/.test(l));
  if (at === -1) at = lines.length;
  const before = lines.slice(0, at);
  while (before.length > 0 && before.at(-1)!.trim() === "") before.pop();
  return [...before, "", ...section, "", ...lines.slice(at)].join("\n");
}
