import type { CronJob } from "../../cron/types.ts";
import { mayBeTold } from "../../cron/visible.ts";
import { keyOfText } from "./notebook.ts";
import type { PlainItem, PlainWords } from "./words.ts";

/**
 * What is set for later, in plain words. Edmund writes a job as a note to
 * himself for when it fires, with the files to open and the tools to use. One
 * the person may not be told of goes to no model to be worded either.
 */

const keyOf = ({ systemEvent }: CronJob): string => `reminder:${keyOfText(systemEvent)}`;

export const reminderItems = (jobs: readonly CronJob[], operator: boolean): PlainItem[] =>
  jobs
    .filter((j) => mayBeTold(j, operator))
    .map((j) => ({ key: keyOf(j), kind: "reminder", text: j.systemEvent }));

export const wordsForReminder = (
  words: ReadonlyMap<string, PlainWords>,
  job: CronJob,
  operator: boolean,
): PlainWords | null => (mayBeTold(job, operator) ? (words.get(keyOf(job)) ?? null) : null);
