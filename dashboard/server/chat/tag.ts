/** What an answer holds, in a word: a page that has it already is told only that. */
export const tagOf = (answer: unknown): string => Bun.hash(JSON.stringify(answer)).toString(36);
