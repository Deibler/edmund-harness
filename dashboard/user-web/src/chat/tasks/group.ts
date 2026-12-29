import type { Topic, TopicArea, WorkItem } from "@api/chat/types";

/** Everything Edmund did for one thing. */
export type Work = {
  id: string;
  /** Null for agents sent off together for something that has no name yet. */
  title: string | null;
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
  const groups = new Map<string, Work>();
  for (const item of items.filter(shown).sort((a, b) => b.startedMs - a.startedMs)) {
    const topic = topicOf(item) ?? byTitle.get(item.title);
    const id = item.team ?? topic?.id ?? `same:${item.title}`;
    const named = item.team ? null : item.title;
    const { title, area } = topic ?? { title: named, area: null };
    const group = groups.get(id) ?? { id, title, area, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  // One on its own goes by its own name: that says more than what it was part of.
  return [...groups.values()].map((g) =>
    g.items.length === 1 && g.items[0]!.kind === "agent" ? { ...g, title: g.items[0]!.title } : g,
  );
}

/** What it is called where all of it goes by one name. */
export const nameOfWork = ({ title, items }: Work): string =>
  title ?? `${items[0]!.title} and ${items.length - 1} more`;
