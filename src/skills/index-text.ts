import type { Config } from "../config/config.ts";
import { log } from "../util/log.ts";
import { visibleSkills } from "./catalog.ts";
import type { SkillGroup } from "./provenance.ts";

/**
 * The skill index: every skill a conversation has, one line each, for the
 * system prompt.
 *
 * Until 2026-11-30 the prompt named no skills beyond the few a person had
 * written into it by hand, and told the model to call `list_skills` before
 * anything with more than one step. Measured over the 90 days before that:
 * when the model did look, it loaded a skill half the time (121 of 235
 * lookups), so matching an ask to a skill was never the hard part. It looked
 * on about one turn in seventy, and less each month (122, 99, 44 lookups)
 * while that paragraph was in every prompt. A skill it has to go and ask
 * about is a skill it does not know it has. So the catalogue is put where
 * the request is read, and the paragraph is gone.
 *
 * Three things this text has to be, because it is in every turn of every
 * conversation:
 *
 *  - Small, and it cannot outgrow its budget. Lines get shorter before any
 *    skill is left out, and what is left out is counted and said.
 *  - The same bytes until the catalogue itself changes: sorted by name, with
 *    no dates, counts or read state. A prompt that changes rewrites the
 *    conversation's cache. What changed, and whether this chat has read it,
 *    is said by `list_skills` and beside the tools, where it costs nothing
 *    until it is true.
 *  - What `list_skills` would show this conversation and no more. Both take
 *    their list from `visibleSkills`.
 */

/**
 * The ceiling, about 1,350 tokens. It holds 39 skills (the 27 on this
 * deployment and the curator's cap of 12) with every line at its longest;
 * the text for them on 2026-11-30 was about 4,500 characters. Measured that
 * day: 1,000 tokens in the prompt cost roughly $15 to $20 a month at
 * November's volume.
 */
export const SKILL_INDEX_BUDGET_CHARS = 5_400;

/** The longest `when:` line a skill's frontmatter may carry. */
export const WHEN_MAX_CHARS = 100;

export type IndexEntry = {
  name: string;
  description: string;
  /** Frontmatter `when:`, the trigger in a line. Null: the description is cut. */
  when?: string | null;
  group: SkillGroup;
  /** Who published it, for a skill that is someone else's. */
  publisher?: string | null;
};

const INTRO =
  "  **Every skill you have here, and the ask each one is for.** A skill is the written playbook for a job that has come up before. When an ask matches a line, `read_skill(name)` before you start: it holds details you will not recall on your own. `list_skills(query?, from?)` has the full descriptions.";

/**
 * Shared skills first and a conversation's own after them, so the part every
 * conversation has reads the same in all of them.
 */
const SECTIONS: { group: SkillGroup; heading: string | null }[] = [
  { group: "system", heading: null },
  {
    group: "curated",
    heading: "  Ones you wrote yourself, from a job that kept arriving in unrelated conversations:",
  },
  { group: "yours", heading: "  Written in this conversation:" },
  {
    group: "public",
    heading: "  Published by someone else (`read_skill` says when they have to be asked first):",
  },
];

/**
 * Line lengths tried in turn, longest first, before lines are given up.
 * Small steps, so a catalogue a little over budget loses the tails of its
 * longest lines and nothing else.
 */
const TRIGGER_CAPS = [WHEN_MAX_CHARS, 90, 80, 70, 60, 50, 40];

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut at a word, never mid-word, and say that it was cut. */
export function clip(text: string, cap: number): string {
  const flat = oneLine(text);
  if (flat.length <= cap) return flat;
  const head = flat.slice(0, cap - 1);
  const lastSpace = head.lastIndexOf(" ");
  const cut = lastSpace > cap / 2 ? head.slice(0, lastSpace) : head;
  return `${cut.replace(/[\s,;:.(\-—]+$/, "")}…`;
}

function label(entry: IndexEntry): string {
  const from = entry.group === "public" && entry.publisher ? ` [from ${entry.publisher}]` : "";
  return `${entry.name}${from}`;
}

function bySection(entries: IndexEntry[]): { heading: string | null; entries: IndexEntry[] }[] {
  const seen = new Set<string>();
  const unique = entries.filter((e) => {
    if (seen.has(e.name)) return false;
    seen.add(e.name);
    return true;
  });
  // Plain code-unit order: the same on every machine, whatever its locale.
  unique.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return SECTIONS.map((s) => ({
    heading: s.heading,
    entries: unique.filter((e) => e.group === s.group),
  })).filter((s) => s.entries.length > 0);
}

function render(
  sections: { heading: string | null; entries: IndexEntry[] }[],
  line: (group: IndexEntry[]) => string[],
): string {
  const out = [INTRO];
  for (const s of sections) {
    if (s.heading) out.push(s.heading);
    out.push(...line(s.entries));
  }
  return out.join("\n");
}

/**
 * The index for these entries, never longer than `budgetChars`.
 *
 * Pure: the same entries in any order give the same text.
 */
export function skillIndexText(
  entries: IndexEntry[],
  budgetChars = SKILL_INDEX_BUDGET_CHARS,
): string {
  const sections = bySection(entries);
  if (sections.length === 0) return "";

  // One line each, as long as fits.
  for (const cap of TRIGGER_CAPS) {
    const text = render(sections, (group) =>
      group.map((e) => `  • ${label(e)} — ${clip(e.when || e.description, cap)}`),
    );
    if (text.length <= budgetChars) return text;
  }

  // Names alone: a skill it can see the name of is still one it can ask about.
  const pointer = "  (Too many to give each a line: `list_skills(query?)` says what each is for.)";
  const names = render(sections, (group) => [`  • ${group.map(label).join(", ")}`]);
  if (names.length + 1 + pointer.length <= budgetChars) return `${names}\n${pointer}`;

  // More names than fit. Keep what does, and count what does not.
  const all = sections.flatMap((s) => s.entries);
  for (let kept = all.length - 1; kept > 0; kept--) {
    const tail = `  …and ${all.length - kept} more: \`list_skills()\` lists them all.`;
    const text = `${INTRO}\n  • ${all.slice(0, kept).map(label).join(", ")}\n${tail}`;
    if (text.length <= budgetChars) return text;
  }
  return "";
}

/**
 * The index for one conversation, from the same list `list_skills` shows it.
 *
 * Answers "" when the catalogue cannot be read: a turn must not fail to start
 * because a skill folder is unreadable.
 */
export function skillIndexFor(input: {
  config: Config;
  dataDir: string;
  sessionKey: string;
  skillsRoot?: string;
}): string {
  try {
    return skillIndexText(
      visibleSkills(input).map((s) => ({
        name: s.name,
        description: s.description,
        when: s.when,
        group: s.group,
        publisher: s.record?.publisher_name ?? s.record?.publisher ?? null,
      })),
    );
  } catch (err) {
    log.warn("skills", "skill index not built; this turn's prompt has none", {
      session: input.sessionKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return "";
  }
}
