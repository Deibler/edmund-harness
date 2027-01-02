import type { Config } from "../config/config.ts";
import { collectIntegrationInstructions } from "../integrations/host.ts";
import * as intSettings from "../integrations/settings.ts";
import { hostAccess, isOperatorDm } from "../security/policy.ts";
import { AddressBook } from "../sessions/address-book.ts";
import { ContactBook } from "../sessions/contacts.ts";
import {
  type SessionKey,
  isGroupSession,
  isMirrorSession,
  profileIdFromKey,
} from "../sessions/key.ts";
import { LearnedNames } from "../sessions/learned-names.ts";
import { groupFilePath, loadPersona, readOptional } from "./persona.ts";
import { type SectionDeps, promptSectionsFor, renderPromptSection } from "./prompt-sections.ts";
import { type SubjectForTurn, snapshotPathFor, subjectForTurn } from "./subject-freeze.ts";
import { GROUP_READ_HINT, PERSON_READ_HINT, buildSystemPrompt } from "./system-prompt.ts";

type PromptInput = {
  sessionKey: SessionKey;
  senderLabel: string;
  senderHandle: string | null;
  sandboxPath: string;
  /** The conversation's skill index, built by whoever starts the turn. */
  skillIndex?: string;
  /** The subject text this conversation's prompt carries (`prepareSubject`). */
  subjectText?: string;
  guest?: {
    tier: "keyed-guest" | "vouched";
    campaignContextPath: string | null;
    loadout: "guest" | "allowlisted";
  };
};

/** Wake-ups have an event label but no sender. The conversation still has
 * a person. Never infer a person from a mirror, agent or guest key. */
export function profileHandle(
  input: Pick<PromptInput, "sessionKey" | "senderHandle" | "guest">,
): string | null {
  if (
    input.guest ||
    isGroupSession(input.sessionKey) ||
    isMirrorSession(input.sessionKey) ||
    input.sessionKey.startsWith("agent:")
  )
    return null;
  const id = profileIdFromKey(input.sessionKey);
  return id && id !== input.sessionKey ? id : input.senderHandle;
}

let names: { config: Config; book: ContactBook } | null = null;

/**
 * What the prompt calls the person this conversation is with: worked out from
 * their handle, never taken from whoever started the turn.
 *
 * A message named them ("Riley"), a scheduled job had only the number, and the
 * recovery sweep passed the number as if it were a name. Each change of who
 * was asking changed two lines near the top of the prompt, and everything
 * after them, the whole conversation, was written to the cache again: 56 of
 * 63 such resumes in eight days, against 60 of 203 where the name held
 * (2026-12-29).
 */
function conversationLabel(
  input: Pick<PromptInput, "senderLabel" | "senderHandle">,
  handle: string | null,
  config: Config,
): string {
  if (!handle) return input.senderLabel;
  if (names?.config !== config) {
    const learned = new LearnedNames(config.paths.data_dir);
    names = { config, book: new ContactBook(config.contacts, new AddressBook(), learned) };
  }
  return names.book.label(handle) ?? handle;
}

/** Build the provider-neutral prompt shared by Claude Code and Codex. */
export function buildRunSystemPrompt(
  input: PromptInput,
  config: Config,
  deps: Omit<SectionDeps, "guest"> = {},
): string {
  const isGroup = isGroupSession(input.sessionKey);
  const isGuest = input.guest != null && input.guest.loadout !== "allowlisted";
  const handle = profileHandle(input);
  return buildSystemPrompt({
    senderLabel: conversationLabel(input, handle, config),
    senderHandle: handle,
    ownerName: config.owner.name,
    operatorAccess:
      !input.guest && isOperatorDm(config, input.sessionKey) ? hostAccess(config) : undefined,
    isGroup,
    isMirror: isMirrorSession(input.sessionKey),
    chatGuid: isGroup ? profileIdFromKey(input.sessionKey) : null,
    sandboxPath: input.sandboxPath,
    subjectText: input.subjectText,
    subjectBudgetBytes: subjectBudgetBytes(isGroup, config),
    separateVenuePrompts: config.behavior.separate_group_prompts,
    integrationInstructions: isGuest
      ? []
      : collectIntegrationInstructions(
          // Whose conversation it is, not who started the turn: a block kept
          // to one person's DM was gone from it in every scheduled turn, and
          // each change wrote the conversation to the cache again. The tools
          // are still decided by the sender (mcp/server.ts).
          { sessionKey: input.sessionKey, handle: handle ?? input.senderHandle },
          config,
        ),
    audienceSections: promptSectionsFor(input.sessionKey, config, {
      ...deps,
      guest: input.guest != null,
    }).map(renderPromptSection),
    radarOmegaEnabled: intSettings.radaromega(config).enabled,
    // A guest on the reduced loadout has no skill tools, so it is told of no
    // skills, whatever the caller built. Decided here, where it is used.
    skillIndex: isGuest ? "" : (input.skillIndex ?? ""),
    guestTier: input.guest?.tier ?? null,
    guestLoadout: input.guest?.loadout ?? null,
    campaignContextPath: input.guest?.campaignContextPath ?? null,
  });
}

export function subjectBudgetBytes(isGroup: boolean, config: Config): number {
  const kb = isGroup
    ? config.behavior.subject_budget_group_kb
    : config.behavior.subject_budget_dm_kb;
  return Math.round(kb * 1024);
}

/**
 * The subject text for this turn's prompt, kept still while the cache is
 * alive (`src/model/subject-freeze.ts`), and the block of notes added since
 * for the top of the envelope. Null for a guest, who gets no subject file.
 */
export function prepareSubject(
  input: PromptInput,
  config: Config,
  state: { warm: boolean; personaChanged: boolean; preview?: boolean },
): SubjectForTurn | null {
  if (input.guest) return null;
  const isGroup = isGroupSession(input.sessionKey);
  let livePath: string | null = null;
  let liveBody = "";
  if (isGroup) {
    livePath = groupFilePath(profileIdFromKey(input.sessionKey));
    liveBody = readOptional(livePath) ?? "";
  } else {
    const person = loadPersona(input.senderLabel, profileHandle(input)).person;
    livePath = person?.path ?? null;
    liveBody = person?.body ?? "";
  }
  return subjectForTurn({
    snapshotPath: snapshotPathFor(config.paths.data_dir, input.sessionKey),
    liveBody,
    livePath,
    budgetBytes: subjectBudgetBytes(isGroup, config),
    readHint: isGroup ? GROUP_READ_HINT : PERSON_READ_HINT,
    warm: state.warm,
    personaChanged: state.personaChanged,
    preview: state.preview,
  });
}
