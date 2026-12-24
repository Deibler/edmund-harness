import type { Topic } from "../../../src/topics/types.ts";

/**
 * Which topic a task was for. It is one that was being talked about around the
 * time the task began, and the task's own words have to name it: two things are
 * often talked about at once, and the time alone filed work under the wrong one.
 */

const NEAR_MS = 90 * 60_000;
/** Words of the instructions that are read. What it is for is said at their start. */
const ASKED_CHARS = 4_000;
/** The least that counts as naming it: about one word of its title that few topics share. */
const ENOUGH = 3;
const TITLE = 3;
const TOLD = 1;

type Task = { startedMs: number; title: string; asked: string };

/** Words by their beginnings, so that "wiring" and "wired" are one. */
const wordsOf = (text: string): Set<string> =>
  new Set(
    (text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).map((w) =>
      w.length > 5 ? w.replace(/(?:ies|ing|ed|es|s)$/, "") : w.replace(/s$/, ""),
    ),
  );

const awayFrom = (topic: Topic, atMs: number): number =>
  Math.min(...topic.spans.map(([from, to]) => Math.max(from - atMs, atMs - to, 0)));

/** What is asked of a person's topics as they stand: read once, however many tasks there are. */
class Named {
  private readonly topics: Array<{ topic: Topic; title: Set<string>; words: Set<string> }>;
  /** How many topics have each word. */
  private readonly having = new Map<string, number>();
  private readonly answers = new Map<string, string | null>();

  constructor(topics: readonly Topic[]) {
    this.topics = topics.map((topic) => {
      const title = wordsOf(topic.title);
      return { topic, title, words: new Set([...title, ...wordsOf(topic.summary)]) };
    });
    for (const { words } of this.topics) {
      for (const word of words) this.having.set(word, (this.having.get(word) ?? 0) + 1);
    }
  }

  /** A task goes by its id and its name: the name it is given later says more than the first. */
  by(id: string, task: Task): string | null {
    const key = `${id} ${task.title}`;
    const known = this.answers.get(key);
    if (known !== undefined) return known;
    const answer = this.find(task);
    this.answers.set(key, answer);
    return answer;
  }

  private find(task: Task): string | null {
    const near = this.topics.filter(({ topic }) => awayFrom(topic, task.startedMs) <= NEAR_MS);
    if (near.length === 0) return null;
    const named = wordsOf(task.title);
    const asked = wordsOf(task.asked.slice(0, ASKED_CHARS));
    let best: { id: string; score: number } | null = null;
    for (const { topic, title, words } of near) {
      let score = 0;
      for (const word of words) {
        const said = named.has(word) ? 2 : asked.has(word) ? 1 : 0;
        if (said > 0) score += (said * (title.has(word) ? TITLE : TOLD)) / this.shared(word);
      }
      if (score >= ENOUGH && score > (best?.score ?? 0)) best = { id: topic.id, score };
    }
    return best?.id ?? null;
  }

  /** A word that many topics have says little about any one of them. */
  private shared(word: string): number {
    return 1 + Math.log2(this.having.get(word) ?? 1);
  }
}

/**
 * The answers for each person. Every open page asks for all of them every
 * second or two, and they change only when a topic does.
 */
export class TaskTopics {
  private readonly people = new Map<string, { as: string; named: Named }>();

  /** For the tasks of one person, with their topics as they are now. */
  among(sessionKey: string, topics: readonly Topic[]): (id: string, task: Task) => string | null {
    const as = JSON.stringify(topics.map((t) => [t.id, t.title, t.summary, t.spans]));
    let known = this.people.get(sessionKey);
    if (known?.as !== as) {
      known = { as, named: new Named(topics) };
      this.people.set(sessionKey, known);
    }
    const { named } = known;
    return (id, task) => named.by(id, task);
  }
}
