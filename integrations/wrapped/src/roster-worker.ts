import type { Config } from "../../../src/config/config.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { ContactBook } from "../../../src/sessions/contacts.ts";
import { roster } from "./collect.ts";

// A full calendar scan can take seconds. Keep the operator dashboard and
// public portal responsive, and only return counts and conversation keys.
self.onmessage = (event: MessageEvent<{ config: Config; year: number }>) => {
  const { config, year } = event.data;
  const chat = new ChatDb(config.paths.chat_db);
  try {
    self.postMessage(roster(config, chat, new ContactBook(config.contacts), Date.now(), year));
  } finally {
    chat.close();
  }
};
