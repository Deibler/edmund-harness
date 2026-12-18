import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { PEOPLE_DIR, PERSONA_DIR, groupFilePath } from "../../model/persona.ts";
import { appendDomainNote } from "../../persona/domains.ts";
import {
  type SelfFile,
  type SelfSection,
  appendSelfNote,
  readSelfFile,
  writeSelfFile,
} from "../../persona/self-memory.ts";
import { isGroupSession, profileIdFromKey } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const SELF_SECTIONS: SelfSection[] = ["opinions", "running-bits", "tastes", "annoyances", "other"];
const SELF_FILES: SelfFile[] = ["SOUL.md", "IDENTITY.md", "AGENTS.md"];

const RememberSelfInput = z.object({
  section: z
    .enum(SELF_SECTIONS as [SelfSection, ...SelfSection[]])
    .describe(
      [
        "Which evolving-character section to append under in SOUL.md:",
        "  • opinions      — positions Edmund has actually held out loud more than once",
        "  • running-bits  — inside jokes, recurring shorthand built up across threads",
        "  • tastes        — specific aesthetic preferences (authors, coffee, bands, movies)",
        "  • annoyances    — real, specific irritations Edmund has pushed back on",
        "  • other         — facts about your own life that fit none of the above",
        "",
        "Choose deliberately; there is no default. It used to be `other`, and 101 of 106 self-notes landed there as recipes and incident write-ups while the four character sections stood still.",
      ].join("\n"),
    ),
  note: z
    .string()
    .min(3)
    .describe(
      "Short prose line — the bullet body. Today's date is added automatically. Idempotent: if the same text already exists under this section, no-op.",
    ),
});

const ReadSelfInput = z.object({
  file: z
    .enum(SELF_FILES as [SelfFile, ...SelfFile[]])
    .default("SOUL.md")
    .describe("Which self-memory file to read."),
});

const UpdateSelfInput = z.object({
  file: z
    .enum(SELF_FILES as [SelfFile, ...SelfFile[]])
    .describe("Which self-memory file to overwrite."),
  body: z
    .string()
    .min(20)
    .describe(
      "FULL new Markdown contents. Replaces everything. Previous version is backed up as <file>.md.bak. Standard flow: read_self_memory → revise locally → update_self_memory.",
    ),
});

const SNIPPET_CHARS = 400;
const MAX_RESULTS = 8;
const MIN_SCORE = 0.05;

const SearchInput = z.object({
  query: z.string().describe("Keywords or phrase to search across persona memory files."),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe(`Maximum results to return (default ${MAX_RESULTS}).`),
});

type MemoryChunk = {
  source: string; // filename, e.g. "IDENTITY.md" or "people/jordan.md"
  text: string;
  score: number;
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9'-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function scoreChunk(chunk: string, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;
  const words = tokenize(chunk);
  if (words.length === 0) return 0;
  const wordSet = new Set(words);
  const tf = new Map<string, number>();
  for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);

  let score = 0;
  for (const qt of queryTokens) {
    const count = tf.get(qt) ?? 0;
    if (count > 0) {
      // TF component (normalized)
      score += count / words.length;
      // Exact phrase bonus
      if (wordSet.has(qt)) score += 0.1;
    }
    // Partial match
    for (const w of wordSet) {
      if (w.includes(qt) && w !== qt) score += 0.02;
    }
  }
  return score / queryTokens.length;
}

function extractSnippet(text: string, queryTokens: string[], maxChars: number): string {
  const lower = text.toLowerCase();
  let bestPos = 0;
  let bestCount = 0;
  const step = 50;

  for (let i = 0; i < lower.length; i += step) {
    const window = lower.slice(i, i + maxChars);
    let count = 0;
    for (const qt of queryTokens) {
      if (window.includes(qt)) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      bestPos = i;
    }
  }

  const start = Math.max(0, bestPos - 20);
  const end = Math.min(text.length, start + maxChars);
  const snippet = text.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${snippet}${suffix}`;
}

/**
 * The files memory_search reads: the top-level persona files, every person's
 * file, and every person's archive. The archiver leaves a pointer to the
 * archive in the live file, and until 2026-12-05 that pointer named this tool
 * while the tool never read archives (3.0 MB archived against 1.5 MB live).
 */
export function loadPersonaFiles(
  personaDir: string = PERSONA_DIR,
  /** In a group: that group's file name, so its file and archive are read
   *  too. No other group's (a group's notes stay in its own chat). */
  opts: { groupFile?: string } = {},
): Array<{ source: string; text: string }> {
  const files: Array<{ source: string; text: string }> = [];

  // Top-level persona files
  for (const name of ["IDENTITY.md", "SOUL.md", "AGENTS.md"]) {
    const path = join(personaDir, name);
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text) files.push({ source: name, text });
    }
  }

  const peopleDir = personaDir === PERSONA_DIR ? PEOPLE_DIR : join(personaDir, "people");
  for (const [dir, label] of [
    [peopleDir, "people"],
    [join(peopleDir, "archive"), "people/archive"],
  ] as const) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".md") || entry.endsWith(".bak")) continue;
      const text = readFileSync(join(dir, entry), "utf8").trim();
      if (text) files.push({ source: `${label}/${entry}`, text });
    }
  }

  if (opts.groupFile) {
    for (const [dir, label] of [
      [join(personaDir, "groups"), "groups"],
      [join(personaDir, "groups", "archive"), "groups/archive"],
    ] as const) {
      const path = join(dir, opts.groupFile);
      if (!existsSync(path)) continue;
      const text = readFileSync(path, "utf8").trim();
      if (text) files.push({ source: `${label}/${opts.groupFile}`, text });
    }
  }

  return files;
}

function splitIntoChunks(text: string, maxChunkChars = 600): string[] {
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if (!para.trim()) continue;
    if (current.length + para.length + 2 > maxChunkChars && current.length > 0) {
      chunks.push(current.trim());
      current = "";
    }
    current += (current ? "\n\n" : "") + para;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** A lesson about a subject. `outcome` is mandatory and includes REJECTED —
 *  ReasoningBank's finding is that failed episodes carry the signal an article
 *  never will, so the schema refuses to let a note omit what actually
 *  happened. */
const RememberSubjectInput = z.object({
  domain: z
    .string()
    .min(3)
    .describe('Subject, plain words. "endurance training", "short-form content".'),
  title: z.string().min(8).describe("The lesson as a claim, one line. Deduped on this."),
  applies: z.string().min(8).describe("Conditions it holds under — and where it does not."),
  learned: z.string().min(12).describe("What was tried and what actually happened."),
  outcome: z
    .enum(["worked", "rejected", "mixed", "untested"])
    .describe(
      "One word, not a sentence: worked, rejected, mixed or untested. The story of what happened goes in `learned`. Record rejections, they are the valuable ones.",
    ),
  source: z
    .string()
    .optional()
    .describe(
      'Where it came from, by role rather than name ("a runner I coach", "a teacher\'s lesson plans"), so one-person claims stay visible. The lesson can surface in anyone\'s conversation.',
    ),
});

const OUTCOMES = ["worked", "rejected", "mixed", "untested"] as const;

/**
 * Mends a `remember_about_subject` call whose `outcome` is a sentence. The
 * description says one word, and 13 of 82 calls in the 11 days to 2026-12-05
 * were refused for prose there; 4 of those lessons were never saved. The text
 * goes on the end of `learned`, and the outcome is the word it starts with, or
 * `untested` when it starts with none. A single unknown word is still refused.
 */
export function repairSubjectLesson(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  notes: string[];
} {
  const outcome = args.outcome;
  if (typeof outcome !== "string") return { args, notes: [] };
  const text = outcome.trim();
  const word = text.toLowerCase();
  if ((OUTCOMES as readonly string[]).includes(word)) {
    return word === outcome ? { args, notes: [] } : { args: { ...args, outcome: word }, notes: [] };
  }
  if (!/\s/.test(text)) return { args, notes: [] };
  const lead = text.match(/^(worked|rejected|mixed|untested)\b/i)?.[1]?.toLowerCase();
  const chosen = lead ?? "untested";
  const learned = typeof args.learned === "string" ? args.learned.trim() : "";
  return {
    args: { ...args, outcome: chosen, learned: learned ? `${learned} Outcome: ${text}` : text },
    notes: [
      `outcome takes one word, so your text was added to the end of learned and the outcome recorded as ${chosen}.${lead ? "" : " If it worked, failed or was mixed, record the lesson again with that word."}`,
    ],
  };
}

export function memoryTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "remember_about_subject",
      description: [
        "Record something you learned about a SUBJECT — endurance training, short-form content, fantasy football, whatever you actually practise. This is how expertise compounds instead of resetting: person files make you specific about someone, this makes you better at the thing.",
        "",
        "When to use: you reasoned something out and it held up, you gave advice and watched what happened, or a piece of conventional wisdom failed in practice. Record REJECTIONS and FAILURES too — 'told a runner to drop lifting, ignored every time' is worth more than a citation, because no article will tell you that.",
        "",
        'This is also where working know-how goes: a recipe that finally worked, a tool or API that behaves differently from its docs, a mistake you made and the check that would have caught it. Name the subject as the job ("video editing", "music generation", "verification"), not the tool.',
        "",
        "NOT for facts about one person (use remember_about_person) or about yourself (remember_about_self). The test: would this still be useful with a different person, next year? Then it belongs here.",
        "",
        "Indexed globally, so it surfaces by recall in any conversation, not just the one it came from. Write it so it is useful and fine for anyone to read: about the subject, no names or contact details.",
      ].join("\n"),
      inputSchema: RememberSubjectInput,
      repair: repairSubjectLesson,
      handler: (args) => {
        try {
          const { path, appended } = appendDomainNote({
            domain: args.domain,
            title: args.title,
            applies: args.applies,
            learned: args.learned,
            outcome: args.outcome,
            source: args.source,
          });
          return {
            content: [
              {
                type: "text",
                text: appended
                  ? `recorded in ${path}`
                  : `no-op: "${args.title}" already recorded in ${path}`,
              },
            ],
          };
        } catch (err) {
          return {
            content: [
              { type: "text", text: `remember_about_subject failed: ${(err as Error).message}` },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: "remember_about_self",
      description: [
        "Append a dated note to one of the evolving-character sections of SOUL.md. This is how you accrete identity over time — opinions you've held publicly, running bits, tastes, things that bug you, durable facts.",
        "",
        "When to use: a position you've stated more than once, a recurring joke that landed, a preference you keep coming back to, a real irritation you've pushed back on. NOT for one-off observations or things specific to one person (use `remember_about_person` for those).",
        "",
        "NOT for how to do a job: recipes, tool or API quirks, workarounds, or the write-up of a mistake and the check that prevents it. SOUL.md is read on every turn of every conversation, so a note about ffmpeg there is paid for in every chat that never touches video. Those go in `remember_about_subject` (or a skill), where recall brings them back when the job comes up.",
        "",
        "Only store what you know first-hand. Check the speaker's words before attributing a statement. Leave the current model, provider and model switches in the run records. A previous character note cannot verify what ran on a later turn.",
        "",
        "The bullet is dated automatically. Re-running with the same text under the same section is a no-op (idempotent), so it's safe to restate if you're not sure. Hot-read: takes effect on the next turn, no restart needed.",
      ].join("\n"),
      inputSchema: RememberSelfInput,
      handler: (args) => {
        try {
          const { path, appended } = appendSelfNote({ section: args.section, note: args.note });
          return {
            content: [
              {
                type: "text",
                text: appended
                  ? `appended to ${path} (${args.section})`
                  : `no-op: already present under ${args.section} in ${path}`,
              },
            ],
          };
        } catch (err) {
          return {
            content: [
              { type: "text", text: `remember_about_self failed: ${(err as Error).message}` },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: "read_self_memory",
      description:
        "Read the current contents of a self-memory file (SOUL.md, IDENTITY.md, or AGENTS.md). AGENTS.md is the full operating-rules document; it is NOT auto-injected into the system prompt to save tokens, so reach for it via this tool when you need to consult red lines, tool discipline, group/DM behavior nuance, etc. SOUL.md and IDENTITY.md ARE auto-injected; read them here when you want to restructure or trim them via `update_self_memory`.",
      inputSchema: ReadSelfInput,
      handler: (args) => {
        const text = readSelfFile(args.file);
        if (!text)
          return { content: [{ type: "text", text: `(no contents yet for ${args.file})` }] };
        return { content: [{ type: "text", text }] };
      },
    },
    {
      name: "update_self_memory",
      description: [
        "Replace a self-memory file wholesale with new Markdown. Use for restructuring (renaming sections, merging duplicates), trimming dead scaffolding, or any edit more complex than appending a bullet — for which `remember_about_self` is much cheaper.",
        "",
        "The previous version is auto-backed-up as <file>.md.bak.",
        "",
        "Standard flow:",
        "  1. read_self_memory(file)",
        "  2. Revise the markdown in your head",
        "  3. update_self_memory(file, body=<full new markdown>)",
        "",
        "Hot-read — takes effect on the next turn.",
      ].join("\n"),
      inputSchema: UpdateSelfInput,
      handler: (args) => {
        try {
          const { path, backupPath } = writeSelfFile(args.file, args.body);
          return {
            content: [
              {
                type: "text",
                text: `wrote ${path} (${args.body.length} chars${backupPath ? `, previous version backed up to ${backupPath}` : ""})`,
              },
            ],
          };
        } catch (err) {
          return {
            content: [
              { type: "text", text: `update_self_memory failed: ${(err as Error).message}` },
            ],
            isError: true,
          };
        }
      },
    },
    {
      name: "memory_search",
      description:
        "Search your memory files for information matching your query: identity, soul and agents, every person's file and the older notes archived out of them, and in a group, the group's own file and its archive. Use to recall facts about people, preferences, relationship history, or any stored context.",
      inputSchema: SearchInput,
      handler: (args) => {
        const maxResults = args.max_results ?? MAX_RESULTS;
        const queryTokens = tokenize(args.query);

        if (queryTokens.length === 0) {
          return {
            content: [{ type: "text", text: "Query is empty — provide keywords to search." }],
            isError: true,
          };
        }

        const personaFiles = loadPersonaFiles(PERSONA_DIR, {
          groupFile: isGroupSession(ctx.sessionKey)
            ? basename(groupFilePath(profileIdFromKey(ctx.sessionKey)))
            : undefined,
        });
        const scored: MemoryChunk[] = [];

        for (const { source, text } of personaFiles) {
          const chunks = splitIntoChunks(text);
          for (const chunk of chunks) {
            const score = scoreChunk(chunk, queryTokens);
            if (score >= MIN_SCORE) {
              scored.push({ source, text: chunk, score });
            }
          }
        }

        scored.sort((a, b) => b.score - a.score);
        const top = scored.slice(0, maxResults);

        if (top.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No matches found for: ${args.query}`,
              },
            ],
          };
        }

        const lines = top.map((c, i) => {
          const snippet = extractSnippet(c.text, queryTokens, SNIPPET_CHARS);
          return `[${i + 1}] ${c.source}\n${snippet}`;
        });

        return {
          content: [
            {
              type: "text",
              text: `Memory search results for "${args.query}":\n\n${lines.join("\n\n---\n\n")}`,
            },
          ],
        };
      },
    },
  ];
}
