/**
 * A job: what the person will get, the helpers working on it, and the channel
 * they work in. Every helper belongs to one, a lone helper to a job of its own.
 *
 * A post's kind and fields come from the tool that made it. Nothing anywhere
 * reads a kind, a claim or a result out of somebody's words.
 */
export type Job = {
  id: string;
  /** The thread that started it, and that hears about it. */
  sessionKey: string;
  title: string;
  /** What the person will get, in a line. */
  outcome: string | null;
  /** What findings may be about. Empty: anything. */
  topics: string[];
  createdAt: number;
  /** Nobody is working on it. Null again when a helper is started on it. */
  endedAt: number | null;
  /** Who stopped the whole of it, when somebody did. */
  stoppedBy: Stopper | null;
  /** Nobody is woken for it: what it makes is settled another way. */
  quiet: boolean;
};

export type Stopper = "edmund" | "person" | "operator";

/** Who wrote a post: one of these, or a helper by its id. The operator is
 *  whoever is at the terminal, in anyone's job. */
type Author = "edmund" | "person" | "operator" | "harness" | (string & {});

export type PostBody = {
  update: { text: string };
  finding: { topic: string; evidence: string; source: string; conclusion: string };
  question: { question: string; best_guess: string };
  blocked: { problem: string; need: string };
  claim: { part: string };
  done: { result: string; files: string[]; unchecked: string };
  /** Edmund, to everyone or to one helper. From a person or the operator it is
   *  for Edmund, who passes on what the helpers should know. */
  message: { text: string };
  /** Edmund's own, or the person's passed on by him. Helpers cannot make one. */
  decision: { text: string; from: "edmund" | "person" };
  /** A post turned out wrong. It stays, marked. */
  wrong: { post: number; why: string };
  /** The harness: a helper stopped without handing its work in. */
  ended: { agent: string; status: "failed" | "canceled"; why: string; by: Stopper | "harness" };
  /** The harness: many posts and nothing new in them. */
  circling: { posts: number };
  /** The harness: nobody is working on the job any more. */
  over: Record<string, never>;
};
export type PostKind = keyof PostBody;

type PostOf<K extends PostKind> = {
  seq: number;
  jobId: string;
  author: Author;
  kind: K;
  body: PostBody[K];
  /** The one helper it is for; null for everyone. */
  to: string | null;
  urgent: boolean;
  replyTo: number | null;
  at: number;
  wrong: { at: number; why: string } | null;
};
export type Post<K extends PostKind = PostKind> = { [P in K]: PostOf<P> }[K];

export type NewPost<K extends PostKind = PostKind> = {
  [P in K]: {
    jobId: string;
    author: Author;
    kind: P;
    body: PostBody[P];
    to?: string | null;
    urgent?: boolean;
    replyTo?: number | null;
  };
}[K];

export type Claim = { part: string; agentId: string; at: number };
