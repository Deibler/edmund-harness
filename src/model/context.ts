import type { Config } from "../config/config.ts";
import { collectIntegrationInstructions } from "../integrations/host.ts";
import * as intSettings from "../integrations/settings.ts";
import { hostAccess, isOperatorDm } from "../security/policy.ts";
import {
  type SessionKey,
  isGroupSession,
  isMirrorSession,
  profileIdFromKey,
} from "../sessions/key.ts";
import { groupFilePath, loadPersona, readOptional } from "./persona.ts";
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

/** Build the provider-neutral prompt shared by Claude Code and Codex. */
export function buildRunSystemPrompt(input: PromptInput, config: Config): string {
  const isGroup = isGroupSession(input.sessionKey);
  const isGuest = input.guest != null && input.guest.loadout !== "allowlisted";
  const handle = profileHandle(input);
  return buildSystemPrompt({
    senderLabel: input.senderHandle ? input.senderLabel : (handle ?? input.senderLabel),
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
          { sessionKey: input.sessionKey, handle: input.senderHandle },
          config,
        ),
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
  state: { warm: boolean; personaChanged: boolean },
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
  });
}
