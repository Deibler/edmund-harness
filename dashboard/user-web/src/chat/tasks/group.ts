import type { Topic, TopicArea, WorkItem } from "@api/chat/types";

/** Everything Edmund did for one thing. */
export type Work = {
  id: string;
  /** Null for agents sent off together for something that has no name yet. */
  title: string | null;
  /** They are on one job, which has a page of its own (jobs/JobPage.tsx). */
  job: boolean;
  area: TopicArea | null;
  /** The latest first. */
  items: WorkItem[];
};

/**
 * Tasks by what they were for: one errand, a topic, or the same job done again
 * and again. What each belongs to is read from all of them, whichever are `shown`.
 */
export function groupWork(
  items: readonly WorkItem[],
  topics: readonly Topic[],
  shown: (w: WorkItem) => boolean = () => true,
): Work[] {
  const byId = new Map(topics.map((t) => [t.id, t]));
  const topicOf = (w: WorkItem) => (w.topicId ? byId.get(w.topicId) : undefined);
  // A job done every morning is for the same thing each time, whatever was talked about that day.
  const byTitle = new Map(items.flatMap((w) => (topicOf(w) ? [[w.title, topicOf(w)!]] : [])));
  const byTeam = new Map(
    items.flatMap((w) => (w.team && topicOf(w) ? [[w.team.id, topicOf(w)!]] : [])),
  );
  const groups = new Map<string, Work>();
  for (const item of items.filter(shown).sort((a, b) => b.startedMs - a.startedMs)) {
    const { team } = item;
    // A helper's name on a job says nothing outside of it.
    const topic = topicOf(item) ?? (team ? byTeam.get(team.id) : byTitle.get(item.title));
    const id = team?.id ?? topic?.id ?? `same:${item.title}`;
    const title = team?.title ?? topic?.title ?? (team ? null : item.title);
    const job = Boolean(team?.title);
    const group = groups.get(id) ?? { id, title, job, area: topic?.area ?? null, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  // One on its own goes by its own name: that says more than what it was part of.
  return [...groups.values()].map((g) =>
    !g.job && g.items.length === 1 && g.items[0]!.kind === "agent"
      ? { ...g, title: g.items[0]!.title }
      : g,
  );
}

/** Each thing by itself, the latest first: a job is one, however many are on it. */
export function eachWork(items: readonly WorkItem[]): Work[] {
  const isAlone = (w: WorkItem) => !w.team?.title;
  const alone = items.filter(isAlone).map((w): Work => {
    return { id: w.id, title: w.title, job: false, area: null, items: [w] };
  });
  return [...groupWork(items, [], (w) => !isAlone(w)), ...alone].sort(
    (a, b) => b.items[0]!.startedMs - a.items[0]!.startedMs,
  );
}

/** All of it as one: how it stands, from when the first of them began to when the last was over. */
export function asOne(work: Work): WorkItem {
  const { items } = work;
  const ends = items.map((w) => w.endedMs);
  const over = ends.every((ms) => ms !== null);
  const has = (status: WorkItem["status"]) => items.some((w) => w.status === status);
  const ended = has("done") ? "done" : has("failed") ? "failed" : "stopped";
  return {
    ...items[0]!,
    id: work.id,
    title: nameOfWork(work),
    outcome: items.find((w) => w.outcome)?.outcome ?? null,
    status: over ? ended : has("running") ? "running" : "waiting",
    startsWhen: null,
    startedMs: Math.min(...items.map((w) => w.startedMs)),
    endedMs: over ? Math.max(...ends) : null,
  };
}

/** What it is called where all of it goes by one name. */
export const nameOfWork = ({ title, items }: Work): string =>
  title ?? `${items[0]!.title} and ${items.length - 1} more`;
