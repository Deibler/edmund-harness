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
 *   2. what is settled ("Settled"), newest first, within an allowance of its
 *      own (a quarter of the budget, counted apart from it);
 *   3. the profile ("Who They Are", "Who's In It", "How to Talk to …"), from
 *      the top;
 *   4. the dynamic ("Our Dynamic", "Group Dynamic"), newest first;
 *   5. every other section in turn, an entry at a time: the standing rules
 *      from the top, the rest newest first, open items two to a round.
 *
 * Step 5 was "open items, then the newest of the rest" until 2026-12-14.
 * Open items are the largest section of a busy file, so they took what was
 * left: across the eight files over the budget, 19 of 158 entries of "What
 * I've Learned" reached the prompt, and for one person 1 of 25, with "does
 * not eat this" and "this app only imports that format" among the 24. A
 * section that is taken last is a section that is not taken. Open items
 * still get the larger share, as what is owed; nothing is starved for them.
 *
 * The settled entries have an allowance of their own because they are what
 * must not fall out of view (`src/persona/settled.ts`), and a share of the
 * same budget would be paid for with the profile.
 *
 * Sections keep their place in the file; a cut section says how many older
 * entries it left out, and the text ends with where the rest is.
 */

/** The settled entries' allowance, as a share of the budget and on top of it. */
const SETTLED_SHARE = 0.25;

/** Entries a section takes each round of step 5. */
const PER_ROUND: Partial<Record<Tier, number>> = { open: 2 };

/** The most the prompt's copy of a file can be: the budget and the settled allowance. */
export function subjectCeilingBytes(budgetBytes: number): number {
  return budgetBytes + Math.floor(budgetBytes * SETTLED_SHARE);
}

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
  const take = (i: number, order: "top" | "newest", room: { left: number } | null = null) => {
    const s = sections[i]!;
    const n = s.entries.length;
    for (let k = 0; k < n; k++) {
      const at = order === "top" ? k : n - 1 - k;
      if (order === "top" ? at < keep[i]! : at >= n - keep[i]!) continue;
      const cost = bytes(s.entries[at]!) + 1;
      if (room) {
        if (cost > room.left) return;
        room.left -= cost;
      } else {
        if (used + cost > budgetBytes) return;
        used += cost;
      }
      keep[i]! += 1;
    }
  };
  const settledRoom = { left: Math.floor(budgetBytes * SETTLED_SHARE) };
  for (const [i, s] of sections.entries()) {
    if (tierOf(s.heading) === "settled") take(i, "newest", settledRoom);
  }
  for (const tier of ["profile", "dynamic"] as const) {
    for (const [i, s] of sections.entries()) {
      if (tierOf(s.heading) === tier) take(i, tier === "profile" ? "top" : "newest");
    }
  }
  // Everything else in turn, so that no section waits for another to finish.
  const shared = sections.flatMap((s, i) => (SHARED_TIERS.has(tierOf(s.heading)) ? [i] : []));
  for (let round = 0, added = true; added && round < 10_000; round++) {
    added = false;
    for (const i of shared) {
      const s = sections[i]!;
      const tier = tierOf(s.heading);
      for (let n = PER_ROUND[tier] ?? 1; n > 0 && keep[i]! < s.entries.length; n--) {
        const at = fromTop(tier) ? keep[i]! : s.entries.length - 1 - keep[i]!;
        const cost = bytes(s.entries[at]!) + 1;
        if (used + cost > budgetBytes) break;
        used += cost;
        keep[i]! += 1;
        added = true;
      }
    }
  }
  // Nothing was left out: the allowance made room for all of it.
  if (sections.every((s, i) => keep[i]! >= s.entries.length)) return body;

  const out: string[] = [];
  if (preamble.trim()) out.push(preamble.trimEnd());
  for (const [i, s] of sections.entries()) {
    const kept = keep[i]!;
    const top = fromTop(tierOf(s.heading));
    const chosen = top ? s.entries.slice(0, kept) : s.entries.slice(s.entries.length - kept);
    const left = s.entries.length - kept;
    const lines = [s.heading];
    if (left > 0 && !top)
      lines.push(`(${left} older ${left === 1 ? "entry" : "entries"} not shown)`);
    lines.push(...chosen);
    if (left > 0 && top) lines.push(`(${left} more not shown)`);
    out.push(lines.join("\n"));
  }
  out.push(pointer);
  return out.join("\n\n");
}

/** Room for "(N older entries not shown)" and its newline. */
const NOTE_RESERVE = 40;

type Section = { heading: string; entries: string[] };
type Tier = "principles" | "settled" | "profile" | "dynamic" | "standing" | "open" | "rest";

/** The tiers that share what the first four leave. */
const SHARED_TIERS: ReadonlySet<Tier> = new Set(["standing", "open", "rest"]);

/** Sections read from the top down: their order is their priority, not their age. */
function fromTop(tier: Tier): boolean {
  return tier === "principles" || tier === "profile" || tier === "standing";
}

function tierOf(heading: string): Tier {
  const h = heading.replace(/^#+\s*/, "").toLowerCase();
  if (h.startsWith("operating principles")) return "principles";
  if (h.startsWith("settled")) return "settled";
  if (/^(who (they|he|she) (are|is)|who's in it|how to talk to)/.test(h)) return "profile";
  if (/^(our|group) dynamic/.test(h)) return "dynamic";
  if (h.startsWith("standing rules")) return "standing";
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
