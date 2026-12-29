/** What closing a thing closes: a topic or a task itself, anything else only from the page (closing.ts). */
export type Closing = { topic: string } | { task: string } | { things: string[] };

/** The names things are put away by. A reminder or a last message is only that one. */
export const nameOf = {
  agent: (id: string) => `agent:${id}`,
  file: (id: string) => `file:${id}`,
  reminder: (id: string, atMs: number) => `reminder:${id}@${atMs}`,
  message: (id: string) => `message:${id}`,
  answer: (task: string, atMs: number) => `answer:${task}@${atMs}`,
};
