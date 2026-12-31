import { setGrokDeliverer } from "../channels/deliver.ts";
import type { SessionPipeline } from "../channels/pipeline.ts";
import type { Config } from "../config/config.ts";
import { createGrokChannel } from "../grok/channel.ts";
import type { GrokRelay } from "../grok/relay.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";

/**
 * The Grok channel: the car's voice assistant.
 *
 * Inert unless [grok].enabled. A remote MCP listener (loopback, behind a
 * tunnel, token-gated) whose one tool runs a real turn in the owner's ordinary
 * iMessage DM session; the reply is returned on the line, or texted if it
 * runs long or the line has given up. See src/grok/relay.ts.
 */
export function wireGrok(d: {
  config: Config;
  pipeline: SessionPipeline;
  contacts: ContactBook;
  state: StateStore;
  locks: SessionLocks;
}): { relay: GrokRelay; stop: () => void } | null {
  const { config, pipeline, contacts, state, locks } = d;
  if (!config.grok.enabled) return null;
  const grokChannel = createGrokChannel({
    config,
    pipeline,
    contacts,
    chatGuidFor: (sessionKey) => state.getSession(sessionKey)?.chatGuid,
    turnRunning: (sessionKey) => locks.isBusy(sessionKey) || pipeline.queuedCount(sessionKey) > 0,
  });
  if (!grokChannel) return null;
  setGrokDeliverer((text, msgGuids) => grokChannel.relay.capture(text, msgGuids));
  return {
    relay: grokChannel.relay,
    stop: () => {
      setGrokDeliverer(null);
      grokChannel.stop();
    },
  };
}
