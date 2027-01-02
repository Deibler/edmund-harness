/**
 * Starting the model before its turn. A process takes about a second and a half
 * to load, and a channel often knows that a turn is coming: the mirror the
 * moment it hears its name, a text while the pause after it is waited out.
 * Everything here is worked out the way the turn itself works it out (turn.ts),
 * so the turn finds a worker that fits. No model call is made.
 */

import { isConversationWarm } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import { deriveGuestLoadout } from "../guests/access.ts";
import type { InboundMessage } from "../imessage/types.ts";
import { envelopeNeedsBrowser } from "../model/mcp-config.ts";
import { prepareModel } from "../model/runner.ts";
import { ensureSandbox } from "../persona/sandbox.ts";
import { voiceBindingFor } from "../sessions/call-binding.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";
import { skillIndexFor } from "../skills/index-text.ts";
import { log } from "../util/log.ts";
import { cleanInbound, senderLabelFor } from "./turn/inbound-text.ts";

type PrepareDeps = {
  config: Config;
  state: StateStore;
  contacts: Pick<ContactBook, "label" | "displayName">;
};

export function prepareChannelTurn(
  sessionKey: SessionKey,
  fromHandle: string,
  deps: PrepareDeps,
): Promise<void> {
  return startAhead(sessionKey, deps, () => ({
    senderLabel: deps.contacts.label(fromHandle) ?? fromHandle,
    senderHandle: fromHandle,
    sandboxLabel: deps.contacts.displayName(fromHandle) ?? null,
    browserHint: false,
  }));
}

/**
 * A text is being held until its sender pauses (pipeline.ts): start what its
 * turn will need, if nothing is running for the conversation. 84 of 234 turns
 * with a person started cold from 2026-12-31 to 2027-01-02, and waited for the
 * load after the pause was over.
 *
 * Called at every message, so it asks the cheap things first. Left out:
 *   - a conversation whose turn is running, or that has a warm worker;
 *   - a first message, whose turn makes the files the prompt is read from;
 *   - a guest, who is let in by the turn and not before it.
 */
export function prepareHeldTurn(
  sessionKey: SessionKey,
  held: readonly InboundMessage[],
  deps: PrepareDeps & { locks: Pick<SessionLocks, "isBusy"> },
): Promise<void> {
  const { config, state, contacts, locks } = deps;
  return startAhead(sessionKey, deps, () => {
    const first = held[0];
    if (!first || !config.claude.pool.enabled) return null;
    if (locks.isBusy(sessionKey) || isConversationWarm(sessionKey)) return null;
    if (voiceBindingFor(sessionKey) || !state.getSession(sessionKey)) return null;
    if (deriveGuestLoadout(sessionKey, config)) return null;
    return {
      senderLabel: senderLabelFor([first], contacts),
      senderHandle: first.fromHandle || null,
      sandboxLabel: first.isGroup ? null : (contacts.displayName(first.fromHandle ?? "") ?? null),
      browserHint: cleanInbound(held, first.isGroup, config.identity.names).some((m) =>
        envelopeNeedsBrowser(m.text),
      ),
    };
  });
}

/** What the turn will have, or null when nothing is to be started for it. */
type Ahead = {
  senderLabel: string;
  senderHandle: string | null;
  sandboxLabel: string | null;
  browserHint: boolean;
};

/** Never rejects: whoever calls it has a message to get on with. */
async function startAhead(
  sessionKey: SessionKey,
  { config, state }: PrepareDeps,
  asked: () => Ahead | null,
): Promise<void> {
  try {
    const turn = asked();
    if (!turn) return;
    await prepareModel(
      {
        sessionKey,
        envelope: "",
        browserHint: turn.browserHint,
        senderLabel: turn.senderLabel,
        senderHandle: turn.senderHandle,
        sandboxPath: ensureSandbox(sessionKey, turn.sandboxLabel),
        skillIndex: skillIndexFor({ config, dataDir: config.paths.data_dir, sessionKey }),
      },
      config,
      state,
    );
  } catch (err) {
    // The turn starts its own worker if this one did not come up.
    log.warn("claude", "could not start a session ahead of its turn", {
      session: sessionKey,
      err: (err as Error).message.slice(0, 200),
    });
  }
}
