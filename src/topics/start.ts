import type { Config } from "../config/config.ts";
import { isAllowlistedDm } from "../gating/allowlist.ts";
import type { ChatDb } from "../imessage/db.ts";
import { askOpenRouter } from "../model/openrouter-text.ts";
import { tierForSessionKey } from "../security/policy.ts";
import { loadSecrets } from "../security/watch/canary.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import { type SessionKey, chatIdFromKey, isDmSession, taskOf } from "../sessions/key.ts";
import { chatGuidsForSession } from "../sessions/session-scope.ts";
import { recordSpend } from "../spend/ledger.ts";
import { REPO_ROOT } from "../util/daemon-restart.ts";
import { log } from "../util/log.ts";
import { type AskSorter, TopicKeeper } from "./keeper.ts";
import { TopicNotes } from "./notes.ts";
import { withoutKeys } from "./outgoing.ts";
import { TopicStore } from "./store.ts";

const TIMEOUT_MS = 60_000;

/**
 * Whether topics are kept of a conversation: an iMessage DM of the operator
 * or a contact. A guest's is a campaign's, and a group has no one person the
 * topics would be for.
 */
export function keepsTopics(config: Config, sessionKey: string): boolean {
  if (!config.topics?.enabled || !isDmSession(sessionKey)) return false;
  if (!sessionKey.startsWith("imessage:dm:")) return false;
  if (!isAllowlistedDm(chatIdFromKey(sessionKey), config)) return false;
  return ["operator", "contact"].includes(tierForSessionKey(config, sessionKey));
}

function askSorter(config: Config): AskSorter {
  const { model } = config.topics;
  return async ({ sessionKey, system, input: asked, schema }) => {
    const { openrouter: apiKey } = config.keys;
    // Read each time: a key changed since the start is a key all the same.
    const input = withoutKeys(asked, loadSecrets(config, config.paths.data_dir, REPO_ROOT));
    const r = await askOpenRouter({ apiKey, model, system, input, schema, timeoutMs: TIMEOUT_MS });
    recordSpend(config.paths.data_dir, {
      sessionKey,
      subsystem: "topics",
      model,
      costUsd: r.costUsd,
      durMs: r.durationMs,
    });
    if (r.error) log.warn("topics", "the sorter did not answer", { err: r.error });
    return r.text;
  };
}

export type TopicsRuntime = {
  /** Something was said in a conversation, on either side. */
  said: (sessionKey: string) => void;
  /** Someone opened the conversation on the website: sort what has piled up. */
  opened: (sessionKey: string) => void;
  /** The block for an incoming message's turn, or null. */
  noteFor: (sessionKey: string, message: string, newThread: boolean) => string | null;
  close: () => void;
};

/** Null when topics are off (`[topics].enabled`). */
export function startTopics(
  config: Config,
  chatDb: ChatDb,
  contacts: ContactBook,
  lastCompactAtMs: (sessionKey: string) => number,
): TopicsRuntime | null {
  if (!config.topics.enabled) return null;
  const store = new TopicStore(config.paths.data_dir);
  const keeper = new TopicKeeper({
    store,
    chatDb,
    chatGuids: (key) => chatGuidsForSession(key as SessionKey, chatDb, contacts),
    // Topics are of the conversation. A task on the website is one thing already.
    keeps: (key) => taskOf(key) === null && keepsTopics(config, key),
    ask: askSorter(config),
  });
  const notes = new TopicNotes({ store, lastCompactAtMs });
  return {
    said: (key) => keeper.said(key),
    opened: (key) => keeper.opened(key),
    noteFor: (key, message, newThread) => {
      const note = keepsTopics(config, key) ? notes.forMessage(key, message, newThread) : null;
      if (!note) return null;
      log.info("topics", "topics shown", { session: key, named: note.named, listed: note.listed });
      return note.text;
    },
    close: () => {
      keeper.close();
      store.close();
    },
  };
}
