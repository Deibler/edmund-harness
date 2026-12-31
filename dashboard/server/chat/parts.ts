import type { ClosedStore } from "../../../src/webchat/closed.ts";
import type { PlainStore } from "../../../src/webchat/plain/store.ts";
import type { TaskStore } from "../../../src/webchat/tasks.ts";
import type { Attachments } from "./attachments.ts";
import type { ChatDeps } from "./deps.ts";
import type { Jobs } from "./jobs.ts";
import type { Previews } from "./previews.ts";
import type { Timeline } from "./timeline.ts";
import type { Work } from "./work.ts";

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
