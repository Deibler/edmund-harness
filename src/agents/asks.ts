import type { Post } from "./job-types.ts";

type Ask = Post<"question" | "blocked">;

const isAsk = (p: Post): p is Ask => p.kind === "question" || p.kind === "blocked";

/** Something came back to it, or it no longer matters: a reply, a word from Edmund to whoever asked, or its end. */
function settles(p: Post, ask: Ask): boolean {
  if (p.seq <= ask.seq) return false;
  if (p.replyTo === ask.seq) return true;
  if (p.author === "edmund") return p.to === ask.author;
  return p.kind === "ended"
    ? p.body.agent === ask.author
    : p.kind === "done" && p.author === ask.author;
}

/** What helpers asked for and have not been given yet, oldest first. */
export const openAsks = (posts: readonly Post[]): Ask[] =>
  posts.filter(isAsk).filter((ask) => !posts.some((p) => settles(p, ask)));
