import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { subjectBudgetBytes } from "../../model/context.ts";
import { groupFilePath, readOptional } from "../../model/persona.ts";
import { readPersonFile, writePersonFile } from "../../persona/crud.ts";
import { lineInView, noteReceipt } from "../../persona/in-view.ts";
import { daysNamed, isTopic, readForBackfill } from "../../persona/settled-backfill.ts";
import {
  ABOUT_MAX_CHARS,
  SETTLED_NOTE_MAX_CHARS,
  SETTLED_STATUSES,
  type SettledStatus,
  type SettledSubject,
  settle,
  settleInFile,
  settledProblem,
  subjectFilePath,
} from "../../persona/settled.ts";
import { type PersonSection, appendPersonNote } from "../../persona/write-note.ts";
import {
  isDmSession,
  isGrokSession,
  isGroupSession,
  isSubagentSession,
  normalizeHandle,
  profileIdFromKey,
} from "../../sessions/key.ts";
import { LearnedNames, vetLearnedName } from "../../sessions/learned-names.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const SECTIONS: PersonSection[] = [
  "who-they-are",
  "our-dynamic",
  "what-ive-learned",
  "shared-history",
  "open-items",
];

const NoteInput = z.object({
  handle: z
    .string()
    .optional()
    .describe(
      "Handle of the person (phone E.164 or email). REQUIRED in groups. In DMs, omit to auto-target the contact.",
    ),
  section: z
    .enum(SECTIONS as [PersonSection, ...PersonSection[]])
    .default("what-ive-learned")
    .describe(
      [
        "Section to append under; one of these five exactly. Dates are added automatically.",
        "  • who-they-are      — personality, background, what they care about",
        "  • our-dynamic       — how they like to be talked to; your posture with them",
        "  • what-ive-learned  — preferences, quirks, recurring topics (the default)",
        "  • shared-history    — dated events worth remembering",
        "  • open-items        — follow-ups, promises, loose ends",
        "There is no 'preferences' section: preferences go in what-ive-learned.",
      ].join("\n"),
    ),
  note: z.string().min(1).describe("Short prose line to append."),
});

const STATUS_SLUGS = Object.keys(SETTLED_STATUSES) as [SettledStatus, ...SettledStatus[]];

const SettleInput = z.object({
  status: z
    .enum(STATUS_SLUGS)
    .describe(
      [
        "What kind of closed it is; one of these four exactly.",
        "  • decided    — a choice made, by them or with them: what was chosen, and over what",
        "  • ruled-out  — looked into and found wrong, dead, already known or not wanted, and why",
        "  • told       — something you said, pitched, sent or advised, and how it was taken",
        "  • done       — a task or promise finished, and where the result is",
      ].join("\n"),
    ),
  about: z
    .string()
    .min(2)
    .max(ABOUT_MAX_CHARS)
    .describe(
      "The short name the thing goes by, in the words it will turn up under again: 'harbour crane', 'thai place on 5th', 'instant payout fee'. This is what the entry is found by: two or three words, the thing's own name as a file, a search result or the person would write it. Leave out the task and the kind of thing it is ('harbour crane', not 'harbour crane lead' or 'crane research').",
    ),
  note: z
    .string()
    .min(1)
    .max(SETTLED_NOTE_MAX_CHARS)
    .describe(
      "One or two sentences: what was settled and the reason, specific enough to stop you redoing it. The date is added automatically.",
    ),
});

const ReadInput = z.object({
  handle: z
    .string()
    .optional()
    .describe(
      "Handle (phone E.164 or email). Omit in a DM for that person; omit in a group for the group's own file.",
    ),
});

const WriteInput = z.object({
  handle: z
    .string()
    .optional()
    .describe("Handle (phone E.164 or email). REQUIRED in groups. Omit in DMs to auto-target."),
  body: z
    .string()
    .min(20)
    .describe(
      "The FULL new Markdown contents of the file. Replaces everything. The previous version is backed up as <file>.md.bak. Typical flow: read_person_file → modify locally → write_person_file with the full new text.",
    ),
});

const NameInput = z.object({
  handle: z
    .string()
    .min(1)
    .describe("The person's phone (E.164) or email, as the roster or transcript shows it."),
  name: z
    .string()
    .describe("What they go by, e.g. 'Pat'. An empty string forgets a name set earlier."),
});

/**
 * Section names the model reaches for that are not sections, and where that
 * content belongs. The description already says there is no `preferences`
 * section, and 19 of the 20 refused calls in the 11 days to 2026-12-05 used
 * it; the other was the group section `recurring-topics`.
 */
const SECTION_ALIASES: Readonly<Record<string, PersonSection>> = {
  preferences: "what-ive-learned",
  "recurring-topics": "what-ive-learned",
};

/** Mends a `remember_about_person` call that names a section by an alias. */
export function repairPersonNote(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  notes: string[];
} {
  const section = args.section;
  if (typeof section !== "string" || !Object.hasOwn(SECTION_ALIASES, section)) {
    return { args, notes: [] };
  }
  const to = SECTION_ALIASES[section]!;
  return {
    args: { ...args, section: to },
    notes: [`There is no "${section}" section, so the note was saved under ${to}.`],
  };
}

export function personTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "remember_about_person",
      description: [
        "Quick append: drop a dated note into one of the standard sections. Use this for small additions; for restructuring, rewriting, or deleting content, use `write_person_file` instead.",
        "",
        "A person's file is in the prompt of your direct chat with them, as a copy cut to fit when the file is long; the answer says whether this note is in that copy. For something closed (decided, ruled out, already told, done) use `settle`, which is kept in view.",
        "",
        "⚠️ CROSS-CHAT: a person's file is read in every later conversation with them and is searchable from others. See `remember_about_person` safety rules in AGENTS.md.",
      ].join("\n"),
      inputSchema: NoteInput,
      repair: repairPersonNote,
      handler: (args) => {
        const handle = targetHandle(ctx, args.handle);
        if (!handle) return errorResult("handle required in group sessions");
        const displayName = ctx.contacts.displayName(handle);
        const path = appendPersonNote({
          handle,
          displayName,
          section: args.section,
          note: args.note,
        });
        const receipt = noteReceipt({
          own: !isGroupSession(ctx.sessionKey) && sameHandle(handle, deriveDmHandle(ctx)),
          body: readOptional(path) ?? "",
          note: args.note,
          budgetBytes: subjectBudgetBytes(false, ctx.config),
        });
        return textResult(`appended to ${path} (${args.section}). ${receipt}`.trim());
      },
    },
    // Not for a sub-agent: it has no conversation of its own to settle into.
    ...(isSubagentSession(ctx.sessionKey ?? "") ? [] : [settleTool(ctx)]),
    {
      name: "name_person",
      description: [
        "Record what someone goes by when the operator's contacts have no name for their number: typically someone in a group introduced as 'the 0001 number is Pat'. From then on every roster and transcript, in every chat, shows them as 'Pat (+1…)' instead of a bare number, so you no longer have to work out who it is each turn.",
        "Only for numbers with no contact name, and never a name that already belongs to one of the operator's contacts. Use what the person or the group actually calls them; don't guess. Pass an empty name to forget it.",
      ].join("\n"),
      inputSchema: NameInput,
      handler: (args) => {
        const handle = normalizeHandle(args.handle);
        if (!handle) return errorResult("handle required");
        const own = [...ctx.config.self.handles, ctx.config.sms.from ?? ""]
          .map(normalizeHandle)
          .filter(Boolean);
        if (own.includes(handle)) return errorResult("that is your own address");
        const known = ctx.contacts.displayName(handle);
        if (known) return errorResult(`${handle} is already in contacts as ${known}`);
        const store = new LearnedNames(ctx.dataDir);
        try {
          if (!args.name.trim()) {
            return textResult(
              store.forget(handle)
                ? `forgot the name for ${handle}`
                : `no name was set for ${handle}`,
            );
          }
          const vetted = vetLearnedName(args.name);
          if (!vetted.ok) return errorResult(`not saved: ${vetted.reason}`);
          const lower = vetted.name.toLowerCase();
          if (ctx.contacts.allKnownNames().some((n) => n.trim().toLowerCase() === lower)) {
            return errorResult(
              `not saved: "${vetted.name}" is already the name of one of the operator's contacts`,
            );
          }
          store.set(handle, vetted.name, ctx.sessionKey);
          return textResult(`saved: ${handle} now shows as ${vetted.name} (${handle})`);
        } finally {
          store.close();
        }
      },
    },
    {
      name: "read_person_file",
      description:
        "Fetch the current contents of a person's memory file, whole: the copy in your prompt may be cut to fit. With no handle: in a DM, that person's; in a group, the group's own file. Use before `write_person_file` when you need to edit, restructure, or remove content.",
      inputSchema: ReadInput,
      handler: (args) => {
        // The group's own file: the pointer at the end of a cut group text
        // names this call.
        if (!args.handle && isGroupSession(ctx.sessionKey)) {
          const body = readOptional(groupFilePathFor(ctx));
          return textResult(body ?? "(no file yet for this group)");
        }
        const handle = targetHandle(ctx, args.handle);
        if (!handle) return errorResult("handle required in group sessions");
        const file = readPersonFile(handle);
        if (!file) return textResult(`(no file yet for ${handle})`);
        return textResult(file.body);
      },
    },
    {
      name: "write_person_file",
      description: [
        "Replace a person's memory file wholesale with new Markdown. Use for restructuring, removing stale notes, merging duplicates, or any edit more complex than a simple append. The previous version is auto-backed-up as <file>.md.bak.",
        "",
        "Standard flow:",
        "  1. read_person_file(handle)",
        "  2. Build the new body in your head — keep the scaffold headings (Who They Are, Our Dynamic, What I've Learned, Shared History, Open Items).",
        "  3. write_person_file(handle, body=<full new Markdown>)",
        "",
        "⚠️ CROSS-CHAT — same privacy rules as remember_about_person. Never write secrets, confidences, or content that would embarrass the person if re-surfaced in another conversation.",
      ].join("\n"),
      inputSchema: WriteInput,
      handler: (args) => {
        const handle = targetHandle(ctx, args.handle);
        if (!handle) return errorResult("handle required in group sessions");
        const displayName = ctx.contacts.displayName(handle);
        const path = writePersonFile({ handle, displayName, body: args.body });
        return textResult(`wrote ${path} (${args.body.length} chars, previous version backed up)`);
      },
    },
  ];
}

/**
 * What is closed in this conversation, written where it stays in view
 * (`src/persona/settled.ts`). It takes parts, not a sentence, so that the
 * line has a name to be found by.
 */
function settleTool(ctx: ToolContext): ToolDef<typeof SettleInput> {
  return {
    name: "settle",
    description: [
      "Record something that is now closed in this conversation, so you do not bring it back as new: a decision, a thing ruled out, something you already told or pitched them, a task finished. One line in this conversation's own file (the person's in a direct chat, the group's in a group).",
      "",
      "Settled entries are kept in your prompt ahead of everything but the operating principles, are put back in front of you after a compaction, and are shown beside a tool result or a message of yours that names one. Settle a thing the moment it closes: a correction from them, a lead that went nowhere, a suggestion they turned down, advice you had to take back. Settling the same `about` again replaces the earlier entry, which is how a verdict changes.",
      "",
      "Not for what is still open (`remember_about_person` open-items) or for facts about the person (the other sections).",
    ].join("\n"),
    inputSchema: SettleInput,
    handler: (args) => {
      const problem = settledProblem(args.about, args.note);
      if (problem) return errorResult(`not saved: ${problem}`);
      const subject = settledSubjectFor(ctx);
      if (!subject) return errorResult("this session has no file of its own to settle into");
      const dir = (ctx as { notesDir?: string }).notesDir;
      const result = dir
        ? settleInFile(join(dir, basename(subjectFilePath(subject))), args)
        : settle(subject, args);
      const where = subject.kind === "group" ? "this group's file" : "their file";
      if (!result.written) {
        return textResult(`already settled, word for word (${result.entry.date}), in ${where}.`);
      }
      const view = lineInView(
        readFileSync(result.path, "utf8"),
        result.entry.line,
        subjectBudgetBytes(subject.kind === "group", ctx.config),
        subject.kind === "group",
      );
      const replaced = result.replaced
        ? ` It replaces the entry of ${result.replaced.date} ([${SETTLED_STATUSES[result.replaced.status]}] ${result.replaced.note}).`
        : "";
      const seen = view.shown
        ? "It fits the next prompt rebuild. The current prompt may still be frozen."
        : `It is saved, but the settled list is past its room in the prompt (${view.sectionShown} of ${view.sectionTotal} shown): it can still be found by name.`;
      // A name the notes use week in, week out is a topic: say so, and let
      // the model decide whether it meant one thing.
      const { notes } = readForBackfill(result.path);
      const days = isTopic(args.about, notes) ? daysNamed(args.about, notes) : 0;
      const wide =
        days > 0
          ? ` That name is a wide one: your notes here use those words on ${days} different days, so this will turn up beside a lot of ordinary work. If you meant one thing, settle it again under that thing's own name.`
          : "";
      return textResult(
        `settled in ${where}: [${SETTLED_STATUSES[args.status]}] ${args.about.trim()}.${replaced} ${seen}${wide}`,
      );
    },
  };
}

/**
 * The file a session's settled entries go in; null for a session with none.
 * A test's context may name another folder (`notesDir`) for the file itself.
 */
function settledSubjectFor(ctx: ToolContext): SettledSubject | null {
  const key = ctx.sessionKey;
  if (isSubagentSession(key)) return null;
  const id = profileIdFromKey(key);
  if (!id) return null;
  if (isGroupSession(key)) return { kind: "group", chatGuid: id, displayName: null };
  // Only a key whose chat id is a person's handle: any other kind of session
  // comes back from profileIdFromKey whole, and is nobody's file.
  if (!isDmSession(key) && !key.startsWith("sms:dm:") && !isGrokSession(key)) return null;
  return { kind: "person", handle: id, displayName: ctx.contacts.displayName(id) };
}

/** That file itself, or null for a session with none. */
export function settledFileFor(ctx: ToolContext): string | null {
  const subject = settledSubjectFor(ctx);
  if (!subject) return null;
  const path = subjectFilePath(subject);
  const dir = (ctx as { notesDir?: string }).notesDir;
  return dir ? join(dir, basename(path)) : path;
}

function sameHandle(a: string, b: string | null): boolean {
  return b !== null && normalizeHandle(a) === normalizeHandle(b);
}

/** Where the session's group file is; a test's context may name another folder. */
function groupFilePathFor(ctx: ToolContext): string {
  const dir = (ctx as { groupsDir?: string }).groupsDir;
  return groupFilePath(profileIdFromKey(ctx.sessionKey), dir);
}

function targetHandle(ctx: ToolContext, handle?: string): string | null {
  const own = deriveDmHandle(ctx);
  if (!handle) return own;
  const canonical = ctx.contacts.canon(handle);
  // A phone number on the SMS line can be an alias of an email on
  // iMessage. Explicitly naming this contact still targets this DM's file.
  return own && ctx.contacts.canon(own) === canonical ? own : canonical;
}

function deriveDmHandle(ctx: ToolContext): string | null {
  if (isGroupSession(ctx.sessionKey)) return null;
  const id = profileIdFromKey(ctx.sessionKey);
  return id === ctx.sessionKey ? null : id;
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
