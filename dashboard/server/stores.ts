import { AgentStore } from "../../src/agents/store.ts";
import { AlertStore } from "../../src/alerts/store.ts";
import { BgJobStore } from "../../src/background/store.ts";
import type { Config } from "../../src/config/config.ts";
import { ConnectionStore } from "../../src/connections/store.ts";
import { CreditStore } from "../../src/credits/store.ts";
import { CronStore } from "../../src/cron/store.ts";
import { GhostPrefsStore } from "../../src/ghost/prefs.ts";
import { ChatDb } from "../../src/imessage/db.ts";
import { AddressBook } from "../../src/sessions/address-book.ts";
import { ContactBook } from "../../src/sessions/contacts.ts";
import { LearnedNames } from "../../src/sessions/learned-names.ts";
import { StateStore } from "../../src/sessions/store.ts";
import { SmsStore } from "../../src/sms/store.ts";
import { loadOrCreateSecret } from "./auth.ts";
import { configureLabels } from "./services/labels.ts";
import { lazySmsSender } from "./services/smsSender.ts";

/**
 * Everything the dashboard reads and writes, opened once and handed to its
 * three servers: the operator's, the public one and the website.
 */
export function openStores(config: Config) {
  const secret = loadOrCreateSecret(config.paths.data_dir);
  const state = new StateStore(config.paths.data_dir);
  const crons = new CronStore(config.paths.data_dir);
  const agents = new AgentStore(config.paths.data_dir);
  const alerts = new AlertStore(config.paths.data_dir);
  const ghostPrefs = new GhostPrefsStore(config.paths.data_dir);
  const bgJobs = new BgJobStore(config.paths.data_dir);
  const addressBook = new AddressBook();
  const contacts = new ContactBook(config.contacts, addressBook);
  const chatDb = new ChatDb(config.paths.chat_db);
  // The text-message line's own records, for the Texts page. Opened only
  // when the line is on.
  const smsStore = config.sms.enabled ? new SmsStore(config.paths.data_dir) : null;
  const learnedNames = new LearnedNames(config.paths.data_dir);
  const learnedName = (h: string) => learnedNames.get(contacts.canon(h));
  // Every page names a conversation through one helper; this is what lets
  // it name one on the text-message line.
  configureLabels({ sms: smsStore, learnedName });
  const smsSender = lazySmsSender(config, smsStore);
  // Generation-credit wallets + the runner that turns recorded payments
  // into OpenRouter limits (immediately after a webhook, and on a sweep).
  const credits = new CreditStore(config.paths.data_dir);

  const connections = new ConnectionStore(config.paths.data_dir);

  return {
    config,
    secret,
    state,
    crons,
    agents,
    alerts,
    ghostPrefs,
    bgJobs,
    contacts,
    chatDb,
    smsStore,
    learnedNames,
    learnedName,
    smsSender,
    credits,
    connections,
  };
}

export type Stores = ReturnType<typeof openStores>;
