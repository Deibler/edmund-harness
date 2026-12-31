import { existsSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  POST_COMPACT_THREAD_CHARS,
  type ThreadDeps,
  recentThreadWindow,
} from "../channels/history.ts";
import { hasResidentWorker } from "../claude/runner.ts";
import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import { unavailableIntegrationSkills } from "../integrations/host.ts";
import {
  type AutoRecallResult,
  lessonsShown,
  recallFailed,
  recallVisibilityRef,
  withRecallLines,
} from "../memory/auto-recall.ts";
import type { OutageEvent } from "../memory/outage.ts";
import { recallableProfile } from "../memory/profile-recall.ts";
import { RecallClient } from "../memory/recall-client.ts";
import { promptFingerprint } from "../model/prompt-sections.ts";
import { anyVoiceLive } from "../sessions/call-binding.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import { relatedChatGuids } from "../sessions/session-scope.ts";
import type { StateStore } from "../sessions/store.ts";
import { skillVisibleTo } from "../skills/author.ts";
import { readDb } from "../skills/installer.ts";
import { every } from "../util/every.ts";
import { humanCount, log, progressBar } from "../util/log.ts";

/**
 * Where the model's verbatim sight of this conversation begins, so recall
 * offers everything older and nothing it can already read.
 *
 * A group turn shows its active thread, and a DM cold start its history
 * lines: those start where they say (`shownSinceMs`). A warm DM shows
 * nothing and relies on the conversation itself, which since its last
 * compaction holds a summary, the thread the post-compaction hook put back
 * (recentThreadWindow before that moment), and everything after. Until
 * 2026-10-29 a warm DM skipped a fixed 48 hours instead, while the operator's DM
 * compacted every 1.2 hours: on the median turn 140 of the previous 2 days'
 * 144 messages were in neither the conversation nor recall.
 *
 * With no compaction or session start recorded, undefined: the caller's
 * fixed window applies.
 */
export function recallSightSince(
  sessionKey: SessionKey,
  chatGuid: string,
  lastCompactAtMs: number,
  deps: ThreadDeps,
  shownSinceMs?: number,
): number | undefined {
  if (shownSinceMs !== undefined) return shownSinceMs;
  if (lastCompactAtMs <= 0) return undefined;
  try {
    const { lines } = recentThreadWindow(sessionKey, chatGuid, deps, {
      beforeMs: lastCompactAtMs,
      budgetChars: POST_COMPACT_THREAD_CHARS,
    });
    return lines[0]?.timestampMs ?? lastCompactAtMs;
  } catch {
    return lastCompactAtMs;
  }
}

/**
 * The daemon's half of recall: it starts the process that holds the index
 * (memory/recall-client.ts), has it index once a minute, and gives the turn
 * pipeline the closure it calls for each inbound. All of it is gated on
 * `memory_recall.enabled` and a provider; when disabled the closure is
 * `undefined`. Failures are swallowed — recall is enrichment, never on the
 * critical reply path.
 */
export function wireRecall(args: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  onOutage: (event: OutageEvent) => void;
}): {
  /** Have the embedding model loaded before a message's recall needs it. */
  warm: () => void;
  /** Start on the search a message that is still being held will need. */
  prepare: (queryText: string) => void;
  /** Memory is short: let the embedding model go. */
  trim: () => void;
  close: () => void;
  autoRecallClosure:
    | ((
        chatGuid: string,
        queryText: string,
        senderHandle?: string | null,
        sessionKey?: SessionKey,
        shownSinceMs?: number,
        coldStart?: boolean,
      ) => Promise<AutoRecallResult>)
    | undefined;
} {
  const { config, state, chatDb, contacts } = args;
  const cfg = config.memory_recall;
  if (!cfg.enabled || cfg.provider === "none") {
    const nothing = () => {};
    return {
      warm: nothing,
      prepare: nothing,
      trim: nothing,
      close: nothing,
      autoRecallClosure: undefined,
    };
  }
  const index = new RecallClient({
    script: new URL("./recall-process.ts", import.meta.url),
    onOutage: args.onOutage,
  });
  index.start();
  const interval = keepIndexed(index, config);

  // Auto-recall closure: pre-fetch top-N semantically similar past messages
  // on every inbound and inject them into the envelope. Only wired when the
  // recall index + provider are both configured.
  // Refs already surfaced in an earlier envelope of the SAME context
  // window. Every envelope persists in the session transcript, so a hit
  // shown once is readable by the model for the rest of the window —
  // re-injecting it each turn just duplicates it down the transcript.
  // Keyed by the session's lastCompactAtMs: a /compact replaces those
  // envelopes with a summary, so the tracker resets and anything the
  // summary lost becomes surfaceable again. In-memory on purpose — a
  // daemon restart forgetting the set only costs one duplicate round.
  // Known edge: a turn that errors AFTER recall ran still marks its refs
  // surfaced though its envelope never reached the transcript. Rare,
  // bounded (suppression lasts until the next compact), and the model
  // can still reach those messages via semantic_search.
  /**
   * Skills this session must not be pointed at.
   *
   * Two reasons a skill can exist but be unusable here: its integration is
   * absent or switched off, or it belongs to a different conversation. The
   * skill index is global (one row per skill, no chat scope), so the filter
   * has to happen at suggestion time.
   */
  const skillsUnavailableTo = (sessionKey?: SessionKey): Set<string> => {
    const out = new Set(unavailableIntegrationSkills(config));
    if (!sessionKey) return out;
    try {
      const dbPath = resolve(
        config.paths.data_dir,
        "state",
        config.skills_marketplace.installed_db,
      );
      for (const [name, record] of Object.entries(readDb(dbPath).skills)) {
        if (!skillVisibleTo(record, sessionKey)) out.add(name);
      }
    } catch {
      // No install db yet — integration filtering alone is still correct.
    }
    return out;
  };

  const surfacedRefs = new Map<
    string,
    { thread: string | null; compactAtMs: number; refs: Set<string> }
  >();
  const SURFACED_CAP = 2000;
  const autoRecallClosure = cfg.auto_recall_enabled
    ? async (
        chatGuid: string,
        queryText: string,
        senderHandle?: string | null,
        sessionKey?: SessionKey,
        shownSinceMs?: number,
        coldStart = false,
      ) => {
        // Outside-context boost lifts hits older than the last
        // compaction — those are messages the model can't directly read
        // anymore (only the summary survives), so surfacing them is
        // exactly when recall is most valuable.
        const lastCompactAtMs = sessionKey && !coldStart ? state.getLastCompactAtMs(sessionKey) : 0;
        const sightSinceMs = sessionKey
          ? recallSightSince(
              sessionKey,
              chatGuid,
              lastCompactAtMs,
              { config, chatDb, contacts },
              shownSinceMs,
            )
          : shownSinceMs;
        const session = sessionKey ? state.getSession(sessionKey) : null;
        // The previous thread may still be stored until the new model
        // run starts. Its recall history does not belong to this turn.
        const previous = sessionKey && !coldStart ? surfacedRefs.get(sessionKey) : undefined;
        const refs =
          previous &&
          previous.thread === session?.claudeSessionId &&
          previous.compactAtMs === lastCompactAtMs
            ? previous.refs
            : new Set<string>();
        const askedAt = Date.now();
        const asking = index.recall(queryText, {
          chatGuid,
          // One person, two lines: what they said by text is in reach of
          // their iMessage conversation, and the other way round.
          alsoChatGuids: sessionKey ? relatedChatGuids(sessionKey, chatDb, contacts) : undefined,
          limit: config.memory_recall.auto_recall_limit,
          minScore: config.memory_recall.auto_recall_min_score,
          // Being addressed by name is not a subject to search for.
          selfNames: config.identity.names,
          excludeRecentMs: config.memory_recall.auto_recall_window_hours * 3_600_000,
          // Recall picks up where the model's verbatim sight ends instead of
          // skipping a fixed window (recallSightSince).
          excludeFromMs: sightSinceMs,
          excludeRefs: refs,
          profile: sessionKey
            ? recallableProfile(sessionKey, config, {
                warm: hasResidentWorker(sessionKey),
                resumedSinceMs:
                  !coldStart && session?.claudeSessionId ? lastCompactAtMs : undefined,
                personaChanged:
                  session?.systemPromptHash != null &&
                  session.systemPromptHash !== promptFingerprint(sessionKey, config),
              })
            : undefined,
          deepSplitDays: config.memory_recall.auto_recall_deep_split_days,
          deepLimit: config.memory_recall.auto_recall_deep_limit,
          recencyHalfLifeMs: config.memory_recall.auto_recall_recency_half_life_days * 86_400_000,
          recencyBoost: config.memory_recall.auto_recall_recency_boost,
          senderHandle: senderHandle ?? undefined,
          senderLimit: config.memory_recall.auto_recall_sender_limit,
          mmrLambda: config.memory_recall.auto_recall_mmr_lambda,
          dedupThreshold: config.memory_recall.auto_recall_dedup_threshold,
          contextCutoffMs: lastCompactAtMs > 0 ? lastCompactAtMs : undefined,
          outsideContextBoost: config.memory_recall.auto_recall_outside_context_boost,
          // Never point the model at a skill it would then be refused: one
          // owned by a switched-off integration, or scoped to another chat.
          // A suggestion that dead-ends is worse than no suggestion.
          suggestSkills: config.memory_recall.suggest_skills,
          skillsToSkip: skillsUnavailableTo(sessionKey),
        });
        const result = await asking.then(
          (found) =>
            withRecallLines(found, (sender) =>
              sender === "me" ? "You" : (contacts.label(sender) ?? sender),
            ),
          (error) => recallFailed((error as Error).message, Date.now() - askedAt),
        );
        const onShown = () => {
          // The memory channel only: it is a record to count from, not news.
          for (const shown of lessonsShown(result.deep)) {
            log.event("memory", "recall", "lesson shown", { session: sessionKey, ...shown });
          }
          if (sessionKey) {
            const thread = state.getSession(sessionKey)?.claudeSessionId ?? null;
            const compactAtMs = state.getLastCompactAtMs(sessionKey);
            // A resume can compact or fall back to a new thread during the run.
            if (thread !== session?.claudeSessionId || compactAtMs !== lastCompactAtMs)
              refs.clear();
            for (const h of [
              ...result.senderInChat,
              ...result.recent,
              ...result.deep,
              ...result.timeScoped,
            ]) {
              refs.add(recallVisibilityRef(h.ref, h.text));
            }
            // Bound per-session growth; dropping the oldest entries only
            // re-permits an occasional duplicate, never loses a memory.
            if (refs.size > SURFACED_CAP) {
              const excess = refs.size - SURFACED_CAP;
              let i = 0;
              for (const ref of refs) {
                if (i++ >= excess) break;
                refs.delete(ref);
              }
            }
            surfacedRefs.set(sessionKey, { thread, compactAtMs, refs });
          }
        };
        return { ...result, onShown };
      }
    : undefined;

  return {
    warm: () => index.warm(),
    prepare: (queryText) => {
      if (cfg.auto_recall_enabled) index.prepare(queryText);
    },
    trim: () => index.trim(),
    close: () => {
      clearInterval(interval);
      index.close();
    },
    autoRecallClosure,
  };
}

/** Have the index catch up once a minute, and say what it took in. */
function keepIndexed(index: RecallClient, config: Config): ReturnType<typeof setInterval> {
  const cfg = config.memory_recall;
  const kickPath = resolve(config.paths.data_dir, "run", "recall-reindex.kick");
  let lastCoverageLogAt = 0;
  let running = false;
  const runTick = async () => {
    // A pass during a call takes processor time the call's audio needs, and
    // one at a time is enough. Nothing is lost: the indexer works from
    // watermarks.
    if (running || anyVoiceLive()) return;
    running = true;
    try {
      // Dashboard "Kick reindex" button: touch the sentinel file. We
      // consume it by unlinking so a single press = one extra tick (the
      // current one we're already running).
      if (existsSync(kickPath)) {
        try {
          unlinkSync(kickPath);
        } catch {}
        console.log("[recall] dashboard kick received");
      }
      const r = await index.tick();
      if (r.messages > 0 || r.people > 0 || r.artifacts > 0) {
        const added: string[] = [];
        if (r.messages > 0) added.push(`+${r.messages} msg`);
        if (r.people > 0) added.push(`+${r.people} people`);
        if (r.artifacts > 0) added.push(`+${r.artifacts} artifacts`);
        console.log(`[recall] ${added.join(" ")}  ${formatCoverage(r.coverage)}`);
        lastCoverageLogAt = Date.now();
      } else if (Date.now() - lastCoverageLogAt > 60 * 60_000) {
        // Quiet ticks: surface coverage hourly so the operator can confirm
        // backfill is alive. Was every 10 min — produced 449 idle lines in
        // the sample window; once an hour is plenty for a "still alive"
        // signal when nothing's actually happening.
        console.log(`[recall] idle  ${formatCoverage(r.coverage)}`);
        lastCoverageLogAt = Date.now();
      }
      // Adaptive: while there's a backlog, immediately fire another
      // tick instead of waiting 60s. Capped by chunkSize per tick.
      if (cfg.adaptive_retick_threshold > 0 && r.messages >= cfg.adaptive_retick_threshold) {
        setImmediate(runTick);
      }
    } catch (err) {
      // Said by the client when the process died or the daemon is stopping;
      // the next minute's pass takes up where this one left off.
      console.warn(`[recall] indexing pass not finished: ${(err as Error).message}`);
    } finally {
      running = false;
    }
  };
  if (cfg.backfill_on_boot) setTimeout(runTick, 3000);
  console.log(`[recall] indexer enabled (provider=${cfg.provider}, model=${cfg.model})`);
  return every(60_000, "index recall", runTick);
}

function formatCoverage(c: {
  indexedMsgs: number;
  totalInWindow: number;
  pendingMsgs: number;
  indexedArtifacts: number;
  totalArtifacts: number;
  indexedPeople: number;
  totalPeople: number;
}): string {
  // msgs: % is of CONSIDERED work (indexed + pending), not total-in-window.
  // Most of the gap to "total" is filtered noise (tapbacks, empty stickers)
  // that the indexer correctly skips — counting them as "missing" made the
  // bar permanently stuck at ~47% even with nothing left to do.
  const considered = c.indexedMsgs + c.pendingMsgs;
  const msgPct = considered > 0 ? (c.indexedMsgs / considered) * 100 : 100;
  const msgsLine =
    c.pendingMsgs === 0
      ? `msgs ${progressBar(100)} caught up · ${humanCount(c.indexedMsgs)} indexed`
      : `msgs ${progressBar(msgPct)} ${msgPct.toFixed(0)}% · ${humanCount(c.indexedMsgs)} indexed · ${humanCount(c.pendingMsgs)} pending`;

  // artifacts/people: cap at 100%. Indexed > total happens when files were
  // present at index time and later moved/deleted — the index still holds
  // the embedding (intentional, so old recalls still work), but showing
  // 144% is meaningless.
  const fmtCurrent = (kind: string, indexed: number, total: number): string => {
    if (total === 0) return `${kind} (none)`;
    if (indexed >= total) {
      return `${kind} ${progressBar(100)} all current · ${indexed} indexed`;
    }
    const pct = (indexed / total) * 100;
    return `${kind} ${progressBar(pct)} ${pct.toFixed(0)}% · ${indexed}/${total}`;
  };
  const artLine = fmtCurrent("artifacts", c.indexedArtifacts, c.totalArtifacts);
  const peopleLine = fmtCurrent("people", c.indexedPeople, c.totalPeople);
  return `${msgsLine}  |  ${artLine}  |  ${peopleLine}`;
}
