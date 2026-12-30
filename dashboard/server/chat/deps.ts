import type { AgentStore } from "../../../src/agents/store.ts";
import type { BgJobStore } from "../../../src/background/store.ts";
import type { Config } from "../../../src/config/config.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import type { TopicStore } from "../../../src/topics/store.ts";
import type { AccessStore, Device } from "../../../src/webchat/access.ts";
import type { Refusal } from "../../../src/webchat/admission.ts";
import type { ClosedStore } from "../../../src/webchat/closed.ts";
import type { DoorClient } from "../../../src/webchat/door.ts";
import type { PlainStore } from "../../../src/webchat/plain/store.ts";
import type { WebChatStore } from "../../../src/webchat/store.ts";
import type { TaskStore } from "../../../src/webchat/tasks.ts";
import type { Attachments } from "./attachments.ts";
import type { Jobs } from "./jobs.ts";
import type { Previews } from "./previews.ts";
import type { Timeline } from "./timeline.ts";
import type { Work } from "./work.ts";

/** What the website's server is built from. */
export type ChatDeps = {
  config: Config;
  /** Why a conversation may not be open here, or null when it may. Asked of the config as it is now. */
  refuses: (sessionKey: string) => Refusal | null;
  /** The same of the page a group has, which is no conversation (webchat/admission.ts). */
  refusesGroup: (sessionKey: string) => Refusal | null;
  dataDir: string;
  /** The site's own address: the only origin a request may come from. */
  origin: string;
  secret: Buffer;
  chatDb: ChatDb;
  contacts: ContactBook;
  crons: CronStore;
  agents: AgentStore;
  bgJobs: BgJobStore;
  store: WebChatStore;
  topics: TopicStore;
  access: AccessStore;
  door: DoorClient;
  /** The built front end. */
  distDir: string;
  mediaDir: string;
};

/** What the routes share: one of each, made in app.ts. */
export type ChatParts = {
  deps: ChatDeps;
  timeline: Timeline;
  attachments: Attachments;
  work: Work;
  jobs: Jobs;
  previews: Previews;
  plain: PlainStore;
  closed: ClosedStore;
  tasks: TaskStore;
};

/** The signed-in browser behind a request. */
export type ChatEnv = { Variables: { device: Device } };
/** The group whose link a request came with. It is nobody in particular, and has no device. */
export type GroupEnv = { Variables: { group: string } };
