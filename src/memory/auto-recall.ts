/**
 * Auto-recall: pre-fetch semantically similar past messages and inject
 * them into the envelope as a "Relevant past messages" block. Runs on
 * every inbound BEFORE the model is invoked, so the model gets the
 * context for free — no `semantic_search` tool call needed for the
 * common case.
 *
 * Failure stance: any error (provider unavailable, embed timeout, store
 * unreadable) is swallowed. Auto-recall is an enrichment — never block
 * the reply on it.
 */

import { humanAge } from "../util/clock.ts";
import { log } from "../util/log.ts";
import { type EmbedProvider, embedQuery } from "./embed-provider.ts";
import type { ProfileChunks } from "./profile-recall.ts";
import { hasRetrievableIntent } from "./query-intent.ts";
import { timeWindowsIn } from "./time-scope.ts";
import { type SearchHit, type VectorStore, normalize } from "./vector-store.ts";

/**
 * Only unseen lines of this conversation's live profile are eligible.
 */
const RECALL_KINDS: Array<"message" | "artifact" | "person-file" | "summary"> = [
  "message",
  "artifact",
  "person-file",
  "summary",
];

/** How many archived self-notes may join the deep block. Deliberately small:
 *  they compete with the conversation's own history for the same slots. */
const SELF_RECALL_LIMIT = 2;

/**
 * The time-scoped block: hits per named window, and their cosine floor, lower
 * than the general one because the window is most of the evidence. Chosen on
 * the replay eval (scripts/recall-eval.ts) over 24 time-anchored questions
 * from the operator's DM, 2026-10-29: without the block 10 reached the model;
 * floor 0.55/0.6/0.65 at 5 hits gave 18/19/18; 0.6 at 3/5/8 hits gave
 * 18/19/22. Only about 0.4% of messages name a time, so 8 lines is cheap.
 */
const TIME_SCOPED_LIMIT = 8;
const TIME_SCOPED_MIN_SCORE = 0.6;

/**
 * At most one skill is ever suggested, and only on a clear match.
 *
 * The measurement that motivated this: over four months, skills were read on
 * ~5% of conversational turns, and 82% of those reads were the four skills the
 * system prompt names by hand. Nothing was discovering the rest. But the
 * failure mode of over-correcting is worse than the gap — a nudge on every
 * turn trains the model to ignore the block, and a wrong suggestion sends it
 * to read three thousand tokens of the wrong playbook.
 *
 * So: one suggestion, and a threshold well above the one used for message
 * recall. A skill description is a dense statement of purpose, so a genuine
 * match scores high; anything marginal is noise and is dropped.
 */
const SKILL_SUGGEST_LIMIT = 1;
const SKILL_MIN_SCORE = 0.55;

export function isLiveProfileChunk(ref: string): boolean {
  return (
    (ref.startsWith("person:") && !ref.startsWith("person:archive/")) ||
    (ref.startsWith("group:") && !ref.startsWith("group:archive/")) ||
    // Live SOUL.md is already injected into every system prompt; recalling it
    // would spend the block on text the model is currently reading. Only the
    // live file: its archive and the domain notes (`self:domains/`) are in no
    // prompt, so recall is the only way they reach a reply. Until 2026-10-25
    // this excluded every `self:` row but the archive, and none of the 246
    // lessons written in the preceding 30 days ever surfaced.
    /^self:SOUL\.md#/.test(ref)
  );
}

/** A profile can be re-chunked under the same ref. Suppress only the
 * actual text shown to the conversation, not its replacement. */
export function recallVisibilityRef(ref: string, text: string): string {
  return isLiveProfileChunk(ref) ? `${ref}:${Bun.hash(text)}` : ref;
}

/** The part of a recall that needs only the message's text (query-ahead.ts). */
export type PreparedQuery = { text: string; vec: Float32Array; words: string[] | undefined };

/** Null when the text has nothing to look up. Throws when it cannot be embedded. */
export async function prepareQuery(
  query: string,
  provider: EmbedProvider,
  store: VectorStore,
  selfNames?: readonly string[],
): Promise<PreparedQuery | null> {
  const text = query.trim();
  if (!hasRetrievableIntent(text, selfNames)) return null;
  const { vectors } = await embedQuery(provider, [text]);
  if (vectors.length === 0) return null;
  return { text, vec: normalize(vectors[0]!), words: wordsOf(store, text) };
}

/** One BM25 lookup for every leg: they all search this same text. */
function wordsOf(store: VectorStore, text: string): string[] | undefined {
  try {
    return store.sparseCandidates(text);
  } catch {
    return undefined;
  }
}

export type AutoRecallOptions = {
  /** What was worked out for this very text beforehand, when it was. */
  prepared?: PreparedQuery | null;
  profile?: ProfileChunks;
  /** Chat guid for scope filter. */
  chatGuid: string;
  /** Other chats that are this same conversation (SearchScope `also`):
   *  the person's conversation on the other line, a second chat.db row. */
  alsoChatGuids?: string[];
  /** Master switch — see config `memory_recall.suggest_skills`, which records
   *  the measurement that keeps it off by default. */
  suggestSkills?: boolean;
  /**
   * Skills this session must never be pointed at — one owned by a
   * switched-off integration, or scoped to a different chat. Suggesting a
   * skill the model would then be refused is worse than suggesting nothing.
   */
  skillsToSkip?: Set<string>;
  /** Max hits to return in the recent block. */
  limit: number;
  /** Drop hits below this cosine score. */
  minScore: number;
  /**
   * The assistant's own trigger words. Being addressed is not a subject, so
   * "Edmund hi" has as little to look up as "hi" does.
   */
  selfNames?: readonly string[];
  /** Exclude messages in this chat already shown in recent history. */
  excludeRecentMs: number;
  /** Absolute boundary that takes the place of `excludeRecentMs`: this chat’s messages at
   *  or after it are left out. A group turn passes where its shown thread
   *  starts. Absolute, because a duration measured before the embed lands
   *  later by the embed's latency and lets the first shown line back in. */
  excludeFromMs?: number;
  /** Optional: drop any hit whose ref is in this set (avoid dupes). */
  excludeRefs?: Set<string>;
  /** Boundary in days for the recent/deep split. Hits within this window
   *  (and outside the excludeRecentMs window) go to `recent`; older hits
   *  go to `deep`. Set to 0 to disable the split (everything is "recent"). */
  deepSplitDays?: number;
  /** Max hits to return in the deep block. */
  deepLimit?: number;
  /** Recency-boost half-life (ms). Applied only to the recent block. */
  recencyHalfLifeMs?: number;
  /** Recency-boost strength. Applied only to the recent block. */
  recencyBoost?: number;
  /**
   * Group chats only: if the current inbound sender is known, run an
   * extra search scoped to that sender within this chat. Lets the
   * envelope render a "what <sender> has said before in this chat"
   * block, surfaced ABOVE the more general chat-scoped block. Pass
   * the same `sender` value the indexer uses (the raw handle, or
   * "me" for the assistant's own messages). Omit in DMs — there's
   * only one other speaker so it's redundant.
   */
  senderHandle?: string;
  /** Max hits to return in the sender-scoped block. */
  senderLimit?: number;
  /** MMR lambda passed through to VectorStore.search. */
  mmrLambda?: number;
  /** Pairwise cosine threshold for hard de-duplication of near-clones. */
  dedupThreshold?: number;
  /** Timestamp before which the model can't directly read messages
   *  (typically `last_compact_at_ms`). Hits older than this get the
   *  `outsideContextBoost` lift. */
  contextCutoffMs?: number;
  /** Multiplicative boost applied to hits older than `contextCutoffMs`. */
  outsideContextBoost?: number;
  /** The moment to recall as of. Production leaves it unset (now); the
   *  replay eval (scripts/recall-eval.ts) sets it to each inbound's time. */
  nowMs?: number;
  /** Search inside the times the message names ("back in June", "on 8/30"),
   *  on top of the other blocks (time-scope.ts). Default on. */
  timeScope?: boolean;
  /** Cosine floor inside a named window. Lower than `minScore`: the window
   *  is itself most of the evidence. */
  timeScopedMinScore?: number;
  /** Most hits shown per named window. */
  timeScopedLimit?: number;
  /** How long to wait for an index that is still loading before going
   *  without recall. Default `RECALL_WARM_WAIT_MS`. */
  warmWaitMs?: number;
  /** How a hit's sender is named on its line, as history lines name them:
   *  "You" for the assistant, the contact's name for a handle. Without it a
   *  handle prints raw. */
  speakerLabel?: (sender: string) => string;
};

/** How long a message waits for an index that is still loading. From its
 *  snapshot the load takes a few seconds; from the index itself, most of a
 *  minute, and no reply should wait for that. */
const RECALL_WARM_WAIT_MS = 8_000;

export type AutoRecallResult = {
  /** Commit visibility only once this model turn has succeeded. */
  onShown?: () => void;
  /** Group-only: hits scoped to the current sender within this chat. */
  senderInChat: SearchHit[];
  /** Hits within the last `deepSplitDays`, ordered by recency-boosted score. */
  recent: SearchHit[];
  /** Hits older than `deepSplitDays`, ordered by pure cosine. Empty when
   *  the split is disabled or no older matches survived the threshold. */
  deep: SearchHit[];
  /** Pre-formatted lines for the sender-in-chat block. */
  senderInChatLines: string[];
  /** Pre-formatted lines for the "Relevant past messages" envelope block. */
  recentLines: string[];
  /** Pre-formatted lines for the "Deep memory" envelope block. */
  deepLines: string[];
  /** Hits inside the time the message names, best first. */
  timeScoped: SearchHit[];
  /** Pre-formatted lines for the time-scoped block. */
  timeScopedLines: string[];
  /** The named time, e.g. "June" or "August 30"; null when none. */
  timeScopeLabel: string | null;
  /** Skill names worth reading for this message. At most one; often empty. */
  skillSuggestions: string[];
  /** Embed call duration (ms). 0 when no embed ran (empty query / disabled). */
  embedMs: number;
  /** Vector search duration (ms). 0 when no search ran. */
  searchMs: number;
  /** True when the index was still loading and the wait for it ran out, so
   *  this message went without recall. Not an error: the next one finds it
   *  loaded. */
  warming?: boolean;
  /** Set when recall could not run for this message. The result is still
   *  empty, because a reply never waits on recall, but it is not the same as
   *  nothing found: a broken embedder read as "no subject" in the log for
   *  364 turns in autumn 2026 before anyone looked. */
  error?: string;
};

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * The recall part of the daemon's one-line inbound log: hits by lane, a
 * search that found nothing, a search that could not run, or nothing at all
 * when the message had no subject to look up.
 */
export function recallLogSegment(
  result: Pick<AutoRecallResult, "embedMs" | "searchMs" | "error" | "warming">,
  total: number,
  lanes: string[],
): string {
  if (result.error) return "recall=ERR";
  if (result.warming) return `recall=WARMING (${result.embedMs}+${result.searchMs}ms)`;
  if (total > 0) {
    return `recall=${total}[${lanes.join("/")}] (${result.embedMs}+${result.searchMs}ms)`;
  }
  if (result.embedMs > 0 || result.searchMs > 0) {
    return `recall=0 (${result.embedMs}+${result.searchMs}ms)`;
  }
  return "";
}

const EMPTY: AutoRecallResult = {
  senderInChat: [],
  recent: [],
  deep: [],
  senderInChatLines: [],
  recentLines: [],
  deepLines: [],
  timeScoped: [],
  timeScopedLines: [],
  timeScopeLabel: null,
  skillSuggestions: [],
  embedMs: 0,
  searchMs: 0,
};

export async function autoRecall(
  query: string,
  provider: EmbedProvider,
  store: VectorStore,
  opts: AutoRecallOptions,
): Promise<AutoRecallResult> {
  const text = query.trim();
  // A message with no subject has nothing to look up, and searching anyway is
  // what surfaced month-old context in answer to "Edmund hi". See query-intent.
  if (!hasRetrievableIntent(text, opts.selfNames)) return EMPTY;

  const embedStart = Date.now();
  const prepared = opts.prepared?.text === text ? opts.prepared : null;
  let qvec: Float32Array;
  try {
    if (prepared) qvec = prepared.vec;
    else {
      const r = await embedQuery(provider, [text]);
      if (r.vectors.length === 0) return EMPTY;
      qvec = normalize(r.vectors[0]!);
    }
  } catch (error) {
    return {
      ...EMPTY,
      embedMs: Date.now() - embedStart,
      error: `embed: ${describeError(error)}`,
    };
  }
  const embedMs = Date.now() - embedStart;
  const searchStart = Date.now();
  // A process that has just started is still loading the index. Searching now
  // would finish that load in one block on this thread: on 2026-11-26 the
  // first message after a restart held the whole daemon for 26.9 s that way,
  // and 29 starts in three days each did the same. The load yields as it
  // goes, so wait for it instead, and only so long: a reply is not held for
  // recall, and the wait counts in the search time the log shows.
  if (!(await store.whenWarm(opts.warmWaitMs ?? RECALL_WARM_WAIT_MS))) {
    return { ...EMPTY, embedMs, searchMs: Date.now() - searchStart, warming: true };
  }
  const sparse = prepared ? prepared.words : wordsOf(store, text);

  const now = opts.nowMs ?? Date.now();
  const excludeCutoff =
    opts.excludeFromMs ?? (opts.excludeRecentMs > 0 ? now - opts.excludeRecentMs : 0);
  const splitMs =
    opts.deepSplitDays && opts.deepSplitDays > 0 ? now - opts.deepSplitDays * 86_400_000 : 0;
  const deepLimit = opts.deepLimit ?? 0;
  // Verify sequence numbers against the live file before applying top-k.
  // A changed file can move a different memory into the same chunk number.
  const ownProfileRefs = new Set<string>();
  if (opts.profile?.size) {
    try {
      const indexed = store.textsForRefs([...opts.profile.keys()]);
      for (const [ref, chunk] of opts.profile) {
        if (indexed.get(ref) === chunk.source) ownProfileRefs.add(ref);
      }
    } catch {
      /* The rest of recall is still useful. */
    }
  }
  const scope = {
    kind: "this-chat" as const,
    chatGuid: opts.chatGuid,
    also: opts.alsoChatGuids,
    ownProfileRefs,
  };
  // A history window covers only messages from the line we showed.
  // Restrict visibility before ranking so already visible material cannot
  // displace useful hits. Explicit time requests may repeat an earlier hit.
  const visibleCandidate = (row: Pick<SearchHit, "ref" | "kind" | "ts" | "chatGuid">) =>
    !(
      row.kind === "message" &&
      row.chatGuid === opts.chatGuid &&
      excludeCutoff > 0 &&
      row.ts >= excludeCutoff
    ) &&
    (!isLiveProfileChunk(row.ref) || ownProfileRefs.has(row.ref));
  const includeRow = (row: Parameters<typeof visibleCandidate>[0]) => {
    if (!visibleCandidate(row) || opts.excludeRefs?.has(row.ref)) return false;
    const chunk = opts.profile?.get(row.ref);
    return !chunk || !opts.excludeRefs?.has(recallVisibilityRef(row.ref, chunk.hidden));
  };
  const unseen = (hit: SearchHit): SearchHit[] => {
    if (
      hit.kind === "person-file" &&
      /\(superseded by a later conversation [^)]+\)\n/.test(hit.text)
    )
      return [];
    if (!isLiveProfileChunk(hit.ref)) return [hit];
    const chunk = opts.profile?.get(hit.ref);
    return chunk && chunk.source === hit.text ? [{ ...hit, text: chunk.hidden }] : [];
  };
  let recent: SearchHit[];
  try {
    recent = store.search(qvec, {
      scope,
      rowKinds: RECALL_KINDS,
      queryText: text,
      sparseRescue: false,
      sparseRefsRanked: sparse,
      includeRow,
      limit: opts.limit + (opts.senderLimit ?? 0),
      minScore: opts.minScore,
      sinceMs: splitMs > 0 ? splitMs : undefined,
      recencyHalfLifeMs: opts.recencyHalfLifeMs,
      recencyBoost: opts.recencyBoost,
      nowMs: now,
      mmrLambda: opts.mmrLambda,
      dedupThreshold: opts.dedupThreshold,
      contextCutoffMs: opts.contextCutoffMs,
      outsideContextBoost: opts.outsideContextBoost,
    });
  } catch (error) {
    return {
      ...EMPTY,
      embedMs,
      searchMs: Date.now() - searchStart,
      error: `search: ${describeError(error)}`,
    };
  }
  recent = recent.filter(includeRow).flatMap(unseen).slice(0, opts.limit);

  // Deep block: older than splitMs. Pure cosine ranking — no recency
  // boost, since by definition everything is "old". Skipped entirely
  // when deepLimit=0 or the split is disabled.
  let deep: SearchHit[] = [];
  if (deepLimit > 0 && splitMs > 0) {
    try {
      deep = store.search(qvec, {
        scope,
        rowKinds: RECALL_KINDS,
        queryText: text,
        sparseRescue: false,
        sparseRefsRanked: sparse,
        includeRow,
        limit: deepLimit + (opts.senderLimit ?? 0),
        minScore: opts.minScore,
        untilMs: splitMs,
        nowMs: now,
        mmrLambda: opts.mmrLambda,
        dedupThreshold: opts.dedupThreshold,
      });
      deep = deep.filter(includeRow).flatMap(unseen).slice(0, deepLimit);
    } catch {
      deep = [];
    }
  }

  // Self block: Edmund's own archived durable context. Globally scoped —
  // SOUL.md is true in every conversation, so unlike a person file it carries
  // no chat guid and the chat-scoped blocks above can never see it.
  //
  // Merged into `deep` rather than returned separately: these notes are by
  // definition older context, which is exactly what the deep block is for,
  // and folding them in keeps the result shape (and every consumer of it)
  // unchanged. Capped small so self-notes can never crowd out the
  // conversation's own history.
  if (deepLimit > 0) {
    try {
      const selfHits = store
        .search(qvec, {
          scope: { kind: "global" },
          rowKinds: ["self-file"],
          queryText: text,
          sparseRescue: false,
          sparseRefsRanked: sparse,
          includeRow,
          limit: SELF_RECALL_LIMIT,
          minScore: opts.minScore,
          nowMs: now,
          mmrLambda: opts.mmrLambda,
          dedupThreshold: opts.dedupThreshold,
        })
        .filter(includeRow)
        .flatMap(unseen)
        .slice(0, SELF_RECALL_LIMIT);
      if (selfHits.length > 0) deep = [...deep, ...selfHits];
    } catch {
      // Recall degrades to chat-scoped hits; never fail a turn over it.
    }
  }

  // Time-scoped block: when the message names a time, search inside it. The
  // blocks above rank by meaning weighted toward recent, so an older moment
  // loses to newer talk on the same subject; "the fireball from June" got
  // the August and September ones on 2026-10-26. At most two windows.
  let timeScoped: SearchHit[] = [];
  let timeScopeLabel: string | null = null;
  const windows = opts.timeScope === false ? [] : timeWindowsIn(text, now).slice(0, 2);
  if (windows.length > 0) {
    const seen = new Set<string>();
    for (const w of windows) {
      // Never inside what the model can already read verbatim.
      const untilMs = w.untilMs;
      if (untilMs <= w.sinceMs) continue;
      try {
        const hits = store
          .search(qvec, {
            scope,
            rowKinds: RECALL_KINDS,
            queryText: text,
            sparseRescue: false,
            sparseRefsRanked: sparse,
            limit: (opts.timeScopedLimit ?? TIME_SCOPED_LIMIT) * 2,
            minScore: opts.timeScopedMinScore ?? TIME_SCOPED_MIN_SCORE,
            sinceMs: w.sinceMs,
            untilMs,
            includeRow: (row) => !seen.has(row.ref) && visibleCandidate(row),
            nowMs: now,
            mmrLambda: opts.mmrLambda,
            dedupThreshold: opts.dedupThreshold,
          })
          .filter((h) => !seen.has(h.ref) && visibleCandidate(h))
          .flatMap(unseen)
          .slice(0, opts.timeScopedLimit ?? TIME_SCOPED_LIMIT);
        for (const h of hits) seen.add(h.ref);
        if (hits.length > 0) {
          timeScoped = [...timeScoped, ...hits];
          timeScopeLabel = timeScopeLabel ? `${timeScopeLabel}, ${w.label}` : w.label;
        }
      } catch {
        // A failed window costs the block, never the turn.
      }
    }
    // Shown once: in the block that says why it was found.
    recent = recent.filter((h) => !seen.has(h.ref));
    deep = deep.filter((h) => !seen.has(h.ref));
  }

  // Sender-in-chat block (group chats): hits authored by the current
  // inbound sender within this chat. Pure cosine ranking — we don't
  // apply a recency boost here because the value of this block is
  // "what does this person tend to say about this topic", which can
  // be old. Run only when a sender handle is supplied; in DMs the
  // caller omits it because the chat-scoped block already covers the
  // single other speaker.
  let senderInChat: SearchHit[] = [];
  const senderLimit = opts.senderLimit ?? 0;
  if (opts.senderHandle && senderLimit > 0) {
    try {
      senderInChat = store.search(qvec, {
        scope,
        senderFilter: opts.senderHandle,
        rowKinds: ["message"],
        queryText: text,
        sparseRescue: false,
        sparseRefsRanked: sparse,
        includeRow,
        limit: senderLimit,
        minScore: opts.minScore,
        nowMs: now,
        mmrLambda: opts.mmrLambda,
        dedupThreshold: opts.dedupThreshold,
        contextCutoffMs: opts.contextCutoffMs,
        outsideContextBoost: opts.outsideContextBoost,
      });
      senderInChat = senderInChat.filter(includeRow).slice(0, senderLimit);
    } catch {
      senderInChat = [];
    }
  }

  // Avoid double-surfacing the same hit in both blocks.
  const senderRefs = new Set(senderInChat.map((h) => h.ref));
  recent = recent.filter((h) => !senderRefs.has(h.ref));
  deep = deep.filter((h) => !senderRefs.has(h.ref));

  const searchMs = Date.now() - searchStart;
  // Per-turn recall summary is folded into the unified [inbound] context
  // line in channels/turn/envelope.ts (sender/recent/deep counts + embed+search timing). The
  // standalone log line used to fire here is redundant — kept only in DEBUG.
  if (process.env.DEBUG) {
    const total = senderInChat.length + recent.length + deep.length;
    const breakdown = [
      senderInChat.length > 0 ? `${senderInChat.length} sender` : null,
      recent.length > 0 ? `${recent.length} recent` : null,
      deep.length > 0 ? `${deep.length} deep` : null,
    ]
      .filter(Boolean)
      .join(", ");
    log.debug(
      "recall",
      total === 0
        ? `no hits  (embed ${embedMs}ms, search ${searchMs}ms)`
        : `${total} hits  [${breakdown}]  (embed ${embedMs}ms, search ${searchMs}ms)`,
      opts.senderHandle ? { from: opts.senderHandle } : undefined,
    );
  }

  if (
    recent.length === 0 &&
    deep.length === 0 &&
    senderInChat.length === 0 &&
    timeScoped.length === 0
  ) {
    return { ...EMPTY, embedMs, searchMs };
  }

  // Skill suggestion. Reuses the query vector already embedded for this turn,
  // so the marginal cost is one index scan — the expensive half is done.
  let skillLines: string[] = [];
  if (opts.suggestSkills) {
    try {
      const hits = store.search(qvec, {
        scope: { kind: "global" },
        rowKinds: ["skill"],
        queryText: text,
        sparseRescue: false,
        sparseRefsRanked: sparse,
        limit: SKILL_SUGGEST_LIMIT,
        minScore: Math.max(opts.minScore, SKILL_MIN_SCORE),
        nowMs: now,
      });
      skillLines = hits
        .filter((h) => !opts.skillsToSkip?.has(h.ref.replace(/^skill:/, "")))
        .slice(0, SKILL_SUGGEST_LIMIT)
        .map((h) => h.ref.replace(/^skill:/, ""));
    } catch {
      // A missing skill index must never cost a turn.
    }
  }

  const found = { ...EMPTY, senderInChat, recent, deep, timeScoped, timeScopeLabel };
  return withRecallLines(
    { ...found, skillSuggestions: skillLines, embedMs, searchMs },
    opts.speakerLabel,
  );
}

/** The hits as the lines a turn shows, each sender named the caller's way.
 *  The daemon does this to what the recall process found: who is called what
 *  is known there. */
export function withRecallLines(
  result: AutoRecallResult,
  speakerLabel?: (sender: string) => string,
): AutoRecallResult {
  const lines = (hits: SearchHit[]) => hits.map((h) => formatLine(h, speakerLabel));
  return {
    ...result,
    senderInChatLines: lines(result.senderInChat),
    recentLines: lines(result.recent),
    deepLines: lines(result.deep),
    timeScopedLines: lines(result.timeScoped),
  };
}

/** Recall that could not be asked. The message goes on without it. */
export function recallFailed(error: string, searchMs: number): AutoRecallResult {
  return { ...EMPTY, searchMs, error };
}

/** The `[YYYY-MM-DD] speaker: ` header the indexer puts on every message row
 *  so dates and handles are searchable (indexer.ts). On a recall line it
 *  repeated the line's own stamp, in UTC where the stamp is local, and spent
 *  part of the 200-character preview. */
const MESSAGE_ROW_HEADER = /^\[\d{4}-\d{2}-\d{2}\] [^:\n]{1,80}: /;

function formatLine(h: SearchHit, speakerLabel?: (sender: string) => string): string {
  const who = h.sender ? (speakerLabel?.(h.sender) ?? (h.sender === "me" ? "You" : h.sender)) : "—";
  const when = isoDay(h.ts);
  // The age is stated, not left to be worked out. An absolute date alone was
  // not enough: a six-week-old item got read as Tuesday's and answered as
  // though it were live.
  const age = humanAge(h.ts);
  const body = h.ref.startsWith("msg:") ? h.text.replace(MESSAGE_ROW_HEADER, "") : h.text;
  const preview = isLiveProfileChunk(h.ref)
    ? body.replace(/\n+/g, " ")
    : isLessonRef(h.ref)
      ? wholeLesson(body)
      : (body.length > 200 ? `${body.slice(0, 200)}…` : body).replace(/\n+/g, " ");
  // Show the raw cosine score so the model can judge match quality
  // without recency confusing it.
  return `  ${when} (${age}) ${who} (${h.score.toFixed(2)}): ${preview}`;
}

/** A row that is one lesson from a subject file (`persona/domains/`). */
function isLessonRef(ref: string): boolean {
  return ref.startsWith("self:domains/");
}

/**
 * Nine lessons in ten fit in this many characters whole (the 90th percentile
 * of 410 was 1,632 on 2026-12-04). At most two are shown a turn.
 */
const LESSON_LINE_CHARS = 1_600;

/**
 * A lesson on one line, whole. A past message is a pointer the model can
 * follow with `search_history`; a lesson is the whole of what there is, and
 * its first 200 characters are its title. One that is too long for the line
 * stops at the end of a sentence, so what is shown is never half a claim.
 */
function wholeLesson(card: string): string {
  const line = card
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ");
  if (line.length <= LESSON_LINE_CHARS) return line;
  const cut = line.slice(0, LESSON_LINE_CHARS);
  const stop = cut.lastIndexOf(". ");
  return `${stop > LESSON_LINE_CHARS / 2 ? cut.slice(0, stop + 1) : cut}…`;
}

/**
 * What is recorded about each lesson a turn was shown: which one, how close
 * a match, and its first line (the subject, the verdict and the title).
 *
 * Nothing recorded this until 2026-12-04, and the saved conversations held
 * 130 of the 410 lesson writes, so whether Edmund had a lesson in front of
 * him when he learned the same thing again could not be answered.
 */
export function lessonsShown(hits: SearchHit[]): { ref: string; score: number; lesson: string }[] {
  return hits
    .filter((h) => isLessonRef(h.ref))
    .map((h) => ({
      ref: h.ref.replace(/^self:domains\//, ""),
      score: Number(h.score.toFixed(2)),
      lesson: h.text.split("\n", 1)[0]!.slice(0, 160),
    }));
}

function isoDay(ms: number): string {
  // 2026-05-13 14:32 — short enough for an envelope, precise enough to
  // disambiguate.
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
