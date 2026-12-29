import { z } from "zod";

/**
 * Who something is for: named lists of people (`[audiences]`), and the parts
 * of the system prompt that are kept to one (`[[prompt_sections]]`).
 *
 * This file says what may be written. Who an entry lets in is decided in
 * src/security/audience.ts, and which sections a conversation carries in
 * src/model/prompt-sections.ts.
 */

/**
 * Words that stand for a kind of conversation, not a person.
 *  - operator: the [security] operator handles.
 *  - everyone: every conversation except a guest's.
 *  - mirror:   the smart mirror, which is a room and not a person.
 */
const AUDIENCE_WORDS = ["operator", "everyone", "mirror"] as const;
type AudienceWord = (typeof AUDIENCE_WORDS)[number];

type AudienceEntry =
  | { kind: "word"; word: AudienceWord }
  | { kind: "name"; name: string }
  | { kind: "group"; chatGuid: string }
  | { kind: "handle"; handle: string };

const NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * One entry of an audience. Null for anything that could not match whoever it
 * was meant for: a person's name (people are known by number or address), and
 * a number without its country code, which equals no handle Messages gives.
 */
export function parseAudienceEntry(raw: string): AudienceEntry | null {
  const entry = raw.trim();
  if ((AUDIENCE_WORDS as readonly string[]).includes(entry))
    return { kind: "word", word: entry as AudienceWord };
  if (/;\+;/.test(entry) || /^sms:CH/.test(entry)) return { kind: "group", chatGuid: entry };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry)) return { kind: "handle", handle: entry };
  if (/^\+[\d\s().-]{7,}$/.test(entry)) return { kind: "handle", handle: entry };
  return NAME.test(entry) ? { kind: "name", name: entry } : null;
}

const HOW_TO_WRITE_ONE = `write a phone number with its country code (+1555…), an email address, a group chat GUID, or one of: ${AUDIENCE_WORDS.join(", ")}`;

const Member = z
  .string()
  .refine((e) => !["name", undefined].includes(parseAudienceEntry(e)?.kind), HOW_TO_WRITE_ONE);
const Entry = z
  .string()
  .refine((e) => parseAudienceEntry(e) !== null, `${HOW_TO_WRITE_ONE}, or a name from [audiences]`);

/** A file directly in persona/, so a section can never reach outside it. */
const PersonaFile = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/, "name a .md file in persona/, without a folder");

export const AudiencesSchema = z
  .record(
    z
      .string()
      .regex(NAME, "name an audience in lower case, such as household")
      .refine((n) => !(AUDIENCE_WORDS as readonly string[]).includes(n), "that word is taken"),
    z.array(Member),
  )
  .default({});

export const PromptSectionsSchema = z
  .array(
    z.strictObject({
      /** The section's heading in the prompt. */
      title: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .regex(/^[^\n#`"]+$/, "a plain one-line heading"),
      /** The text, a file in persona/. Edits apply without a restart. */
      file: PersonaFile,
      /** Who gets it. Nobody, when this is left out. */
      audience: z.array(Entry).default([]),
      /** A longer file in persona/ that stays out of the prompt. The same
       *  audience can open it with a tool, and nobody else has the tool. */
      reference: PersonaFile.optional(),
    }),
  )
  .default([{ title: "Home", file: "HOME.md", audience: ["operator"] }]);

type Sectioned = {
  audiences: z.infer<typeof AudiencesSchema>;
  prompt_sections: z.infer<typeof PromptSectionsSchema>;
};

/**
 * What one field cannot see: an audience nobody defined, and two sections with
 * one title. Refused as the config loads. A misspelt audience would otherwise
 * be a section that silently reaches no one.
 */
export function checkPromptSections(config: Sectioned): void {
  const titles = new Set<string>();
  for (const section of config.prompt_sections) {
    const title = section.title.toLowerCase();
    if (titles.has(title))
      throw new Error(`[[prompt_sections]]: two sections are titled "${section.title}"`);
    titles.add(title);
    for (const raw of section.audience) {
      const entry = parseAudienceEntry(raw);
      if (entry?.kind === "name" && !Object.hasOwn(config.audiences, entry.name))
        throw new Error(
          `[[prompt_sections]] "${section.title}": there is no audience named "${entry.name}" in [audiences]`,
        );
    }
  }
}
