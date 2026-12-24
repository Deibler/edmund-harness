import { existsSync } from "node:fs";
import { loadPortalSecret } from "../portal/token.ts";
import { AccessStore } from "./access.ts";
import { ClosedStore } from "./closed.ts";
import { eraseFiles } from "./files.ts";
import { PastTurns } from "./past-turns.ts";
import { PlainStore } from "./plain/store.ts";
import { SentFiles } from "./sent-files.ts";
import { WebChatStore, webChatDbPath } from "./store.ts";
import { TaskStore } from "./tasks.ts";

/**
 * Erase a conversation's website side: what was said there and in its tasks,
 * its files and every sign-in. Returns the number of messages removed.
 */
export function eraseWebsite(dataDir: string, sessionKey: string): number {
  if (!existsSync(webChatDbPath(dataDir))) return 0;
  const store = new WebChatStore(dataDir);
  const access = new AccessStore(dataDir, loadPortalSecret(dataDir), {
    linkMinutes: 0,
    idleDays: 0,
    maxDays: 0,
  });
  try {
    access.signOut(sessionKey);
    access.forgetNotices(sessionKey);
    eraseFiles(dataDir, sessionKey);
    new SentFiles(store.db).erase(sessionKey);
    new PlainStore(store.db).erase(sessionKey);
    new ClosedStore(store.db).erase(sessionKey);
    new PastTurns(store.db).erase(sessionKey);
    new TaskStore(store.db).erase(sessionKey);
    return store.erase(sessionKey);
  } finally {
    access.close();
    store.close();
  }
}
