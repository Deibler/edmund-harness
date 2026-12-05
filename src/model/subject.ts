/**
 * The person or group file, as it goes into the system prompt: whole when it
 * fits the budget, cut to the parts that matter most when it does not.
 *
 * The file itself is never shortened here. The tools, the archive, recall and
 * hand edits all read the whole file; only the prompt's copy is bounded. On
 * 2026-12-05 the five largest person files were 29 to 47 KB, in every turn of
 * their conversations, and the archiver could not bring them near its 6 KB
 * target because what grew was what it may not touch.
 *
 * What is kept, in this order, until the budget is spent:
 *   1. the title and anything above the first section, and the operating
 *      principles, whole (never cut, even past the budget);
 *   2. the profile ("Who They Are", "Who's In It", "How to Talk to …"), from
 *      the top;
 *   3. the dynamic ("Our Dynamic", "Group Dynamic"), newest first;
 *   4. open items, newest first;
 *   5. the newest entries of every other section.
 * Sections keep their place in the file; a cut section says how many older
 * entries it left out, and the text ends with where the rest is.
 */

/** Text that fits as it is comes back byte for byte. */
export function renderSubject(body: string, budgetBytes: number, readHint: string): string {
  if (bytes(body) <= budgetBytes) return body;
  const { preamble, sections } = parse(body);

  const keep = sections.map((s) => (tierOf(s.heading) === "principles" ? s.entries.length : 0));
  const pointer = pointerLine(bytes(body), readHint);
  // Counted the way the text is joined below: each part is followed by a
  // blank line, each entry by a newline, and a cut section has a note.
  let used = bytes(preamble.trimEnd()) + 2 + bytes(pointer);
  for (const [i, s] of sections.entries()) {
    used += bytes(s.heading) + 2 + NOTE_RESERVE;
    if (keep[i]) used += s.entries.reduce((n, e) => n + bytes(e) + 1, 0);
  }

  // Take entries one at a time, in priority order, and stop at the first
  // that does not fit, so what a section shows is one unbroken run.
  const take = (i: number, order: "top" | "newest") => {
    const s = sections[i]!;
    const n = s.entries.length;
    for (let k = 0; k < n; k++) {
      const at = order === "top" ? k : n - 1 - k;
      if (order === "top" ? at < keep[i]! : at >= n - keep[i]!) continue;
      const cost = bytes(s.entries[at]!) + 1;
      if (used + cost > budgetBytes) return;
      used += cost;
      keep[i]! += 1;
    }
  };
  for (const tier of ["profile", "dynamic", "open"] as const) {
    for (const [i, s] of sections.entries()) {
      if (tierOf(s.heading) === tier) take(i, tier === "profile" ? "top" : "newest");
    }
  }
  // The rest, newest first, one entry from each section in turn, so a long
  // history does not crowd out what was learned.
  const rest = sections.flatMap((s, i) => (tierOf(s.heading) === "rest" ? [i] : []));
  for (let round = 0, added = true; added && round < 10_000; round++) {
    added = false;
    for (const i of rest) {
      const s = sections[i]!;
      if (keep[i]! >= s.entries.length) continue;
      const cost = bytes(s.entries[s.entries.length - 1 - keep[i]!]!) + 1;
      if (used + cost > budgetBytes) continue;
      used += cost;
      keep[i]! += 1;
      added = true;
    }
  }

  const out: string[] = [];
  if (preamble.trim()) out.push(preamble.trimEnd());
  for (const [i, s] of sections.entries()) {
    const kept = keep[i]!;
    const tier = tierOf(s.heading);
    const fromTop = tier === "principles" || tier === "profile";
    const chosen = fromTop ? s.entries.slice(0, kept) : s.entries.slice(s.entries.length - kept);
    const left = s.entries.length - kept;
    const lines = [s.heading];
    if (left > 0 && !fromTop)
      lines.push(`(${left} older ${left === 1 ? "entry" : "entries"} not shown)`);
    lines.push(...chosen);
    if (left > 0 && fromTop) lines.push(`(${left} more not shown)`);
    out.push(lines.join("\n"));
  }
  out.push(pointer);
  return out.join("\n\n");
}

/** Room for "(N older entries not shown)" and its newline. */
const NOTE_RESERVE = 40;

type Section = { heading: string; entries: string[] };
type Tier = "principles" | "profile" | "dynamic" | "open" | "rest";

function tierOf(heading: string): Tier {
  const h = heading.replace(/^#+\s*/, "").toLowerCase();
  if (h.startsWith("operating principles")) return "principles";
  if (/^(who (they|he|she) (are|is)|who's in it|how to talk to)/.test(h)) return "profile";
  if (/^(our|group) dynamic/.test(h)) return "dynamic";
  if (h.startsWith("open items")) return "open";
  return "rest";
}

/**
 * Split on level-2 headings only: a `###` subsection stays inside its
 * section. (The archiver once matched only `^##\s+`, could not see `###`
 * subsections, and one grew to half the system prompt.)
 */
function parse(body: string): { preamble: string; sections: Section[] } {
  const lines = body.split("\n");
  const preamble: string[] = [];
  const sections: Section[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  const close = () => {
    if (current) sections.push({ heading: current.heading, entries: entriesOf(current.lines) });
  };
  for (const line of lines) {
    if (/^##\s+\S/.test(line)) {
      close();
      current = { heading: line.trimEnd(), lines: [] };
    } else if (current) current.lines.push(line);
    else preamble.push(line);
  }
  close();
  return { preamble: preamble.join("\n"), sections };
}

/**
 * The units a section is cut in: a bullet with the lines that continue it, a
 * subsection with everything under it, or a paragraph.
 */
function entriesOf(lines: string[]): string[] {
  const entries: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) entries.push(text);
    current = [];
  };
  for (const line of lines) {
    const startsEntry = /^([-*+]|\d+[.)])\s/.test(line) || /^#{3,}\s/.test(line);
    const insideSubsection = current.length > 0 && /^#{3,}\s/.test(current[0]!);
    if (startsEntry && !(insideSubsection && !/^#{3,}\s/.test(line))) flush();
    else if (!line.trim() && !insideSubsection) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return entries;
}

function pointerLine(fullBytes: number, readHint: string): string {
  return `_These notes are cut to fit (${Math.round(fullBytes / 1024)} KB in all). ${readHint}_`;
}

function bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}
