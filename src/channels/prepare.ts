/**
 * A channel that knows a message is coming (the mirror, the moment it hears
 * its name) asks for the session's model to be started. Everything here is
 * worked out the way the turn itself works it out (turn.ts), so the turn finds
 * a worker that fits.
 */

import type { Config } from "../config/config.ts";
import { prepareModel } from "../model/runner.ts";
import { ensureSandbox } from "../persona/sandbox.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { skillIndexFor } from "../skills/index-text.ts";
import { log } from "../util/log.ts";

export async function prepareChannelTurn(
  sessionKey: SessionKey,
  fromHandle: string,
  deps: { config: Config; state: StateStore; contacts: Pick<ContactBook, "label" | "displayName"> },
): Promise<void> {
  const { config, state, contacts } = deps;
  try {
    await prepareModel(
      {
        sessionKey,
        envelope: "",
        browserHint: false,
        senderLabel: contacts.label(fromHandle) ?? fromHandle,
        senderHandle: fromHandle,
        sandboxPath: ensureSandbox(sessionKey, contacts.displayName(fromHandle) ?? null),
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
