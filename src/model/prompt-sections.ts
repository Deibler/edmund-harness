import { join } from "node:path";
import type { Config } from "../config/config.ts";
import { deriveGuestLoadout } from "../guests/access.ts";
import { type GroupMembers, inAudience } from "../security/audience.ts";
import type { SessionKey } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { PERSONA_DIR, personaFingerprint, readOptional } from "./persona.ts";

/**
 * The parts of the system prompt that are for some conversations and not
 * others: `[[prompt_sections]]` in config.toml, each a file in persona/ and
 * the audience it is for (src/security/audience.ts).
 *
 * `promptSectionsFor` is the only place that decides. The prompt, the
 * fingerprint that tells a conversation its prompt changed, and the tool that
 * opens a section's longer file all ask it, so none of them can disagree.
 */
export type PromptSection = {
  title: string;
  text: string;
  /** The longer file, when the section has one and it is there. */
  referencePath: string | null;
};

export type SectionDeps = {
  /** This session is a guest's, whatever its key says. */
  guest?: boolean;
  personaDir?: string;
  groupMembers?: GroupMembers;
};

let readGroupMembers: GroupMembers = () => null;

/** Who is in a group chat. Set once as the daemon starts; until it is, no
 *  group is in an audience by its members. */
export function setGroupMembers(reader: GroupMembers | null): void {
  readGroupMembers = reader ?? (() => null);
}

function membersOrNull(read: GroupMembers): GroupMembers {
  return (chatGuid) => {
    try {
      return read(chatGuid);
    } catch (err) {
      log.warn("model", "could not read a group's members; its sections are left out", {
        chat: chatGuid,
        err: (err as Error).message.slice(0, 200),
      });
      return null;
    }
  };
}

const missing = new Set<string>();

function sayMissingOnce(title: string, path: string): void {
  if (missing.has(path)) return;
  missing.add(path);
  log.warn("model", "a prompt section's file is missing or empty", { section: title, path });
}

export function promptSectionsFor(
  sessionKey: SessionKey,
  config: Config,
  deps: SectionDeps = {},
): PromptSection[] {
  const declared = config.prompt_sections ?? [];
  if (declared.length === 0 || deps.guest) return [];
  // A caller that does not know this is a guest's session is not a way round it.
  if (config.guest_access?.enabled && deriveGuestLoadout(sessionKey, config)) return [];
  const dir = deps.personaDir ?? PERSONA_DIR;
  const members = membersOrNull(deps.groupMembers ?? readGroupMembers);
  const out: PromptSection[] = [];
  for (const section of declared) {
    if (!inAudience(config, section.audience, sessionKey, members)) continue;
    const path = join(dir, section.file);
    const text = readOptional(path);
    if (!text) {
      sayMissingOnce(section.title, path);
      continue;
    }
    const reference = section.reference ? join(dir, section.reference) : null;
    const hasReference = reference !== null && readOptional(reference) !== undefined;
    if (reference && !hasReference) sayMissingOnce(section.title, reference);
    out.push({ title: section.title, text, referencePath: hasReference ? reference : null });
  }
  return out;
}

export function renderPromptSection(section: PromptSection): string {
  const more = section.referencePath
    ? `\n\nThe full notes behind this: \`read_section_details(section)\` with section "${section.title}". Open them before answering a question this summary does not settle.`
    : "";
  return `# ${section.title}\n\n${section.text}${more}`;
}

/**
 * What a conversation's prompt was built from: the shared persona files, and
 * the sections this conversation carries. So editing a section, or putting
 * someone on its list or taking them off, is a changed prompt for the
 * conversations it concerns and for no other.
 */
export function promptFingerprint(
  sessionKey: SessionKey,
  config: Config,
  deps: SectionDeps = {},
): string {
  const shared = personaFingerprint();
  const sections = promptSectionsFor(sessionKey, config, deps).map(renderPromptSection);
  if (sections.length === 0) return shared;
  return new Bun.CryptoHasher("sha256")
    .update([shared, ...sections].join("\n---\n"))
    .digest("hex") as string;
}
