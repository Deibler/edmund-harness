import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import type { HistoryLine } from "../imessage/history.ts";
import type { SideTranscript } from "../imessage/side-transcript.ts";
import { threadFromEnv } from "../sessions/key.ts";
import { withoutSignIn } from "../util/sign-in-text.ts";
import { WebChatStore, type WebMessage, webChatDbPath } from "./store.ts";

/**
 * A website message as one line of the conversation, as its readers here are
 * to have it: the model, search, the topics. The person's own page reads the
 * store and shows what was written as it was written.
 */
function toHistoryLine(m: WebMessage): HistoryLine {
  const files = m.files.map((f) => `[file: ${basename(f.name)}]`);
  return {
    msgGuid: m.guid,
    // No chat.db row: negative, as the message's own inbound had.
    rowId: -m.id,
    timestampMs: m.atMs,
    fromHandle: m.fromHandle,
    fromMe: m.fromMe,
    text: [withoutSignIn(m.body, m.fromMe), ...files].filter(Boolean).join(" "),
    isTapback: false,
    tapbackTargetIsMe: false,
    tapbackTargetHandle: "",
  };
}

/** `reader`: the thread it is read for. A task sees its own lines among the conversation's. */
export function sideTranscriptOf(store: WebChatStore, reader = ""): SideTranscript {
  return {
    before: (chatGuid, beforeMs, limit) =>
      store.before(chatGuid, beforeMs, limit, reader).map(toHistoryLine),
    countBefore: (chatGuid, beforeMs) => store.countBefore(chatGuid, beforeMs, reader),
    inTasks: (sessionKey, beforeMs, limit) =>
      store.inTasks(sessionKey, beforeMs, limit).map(toHistoryLine),
    search: (chatGuids, filter) => store.search(chatGuids, filter).map(toHistoryLine),
    find: (guid) => {
      const m = store.find(guid);
      return m && { line: toHistoryLine(m), files: m.files.map((f) => f.path) };
    },
  };
}

/**
 * Read this process's conversations together with what was said on the
 * website. Called once wherever a process opens chat.db to read conversations.
 * Nothing changes while the website is off or has never been used.
 */
export function attachWebTranscript(chatDb: ChatDb, config: Config, dataDir: string): void {
  if (!config.webchat?.enabled || !existsSync(webChatDbPath(dataDir))) return;
  chatDb.side = sideTranscriptOf(new WebChatStore(dataDir), threadFromEnv());
}
