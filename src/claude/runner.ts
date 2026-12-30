import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { injectIntoCodexTurn } from "../codex/mid-turn.ts";
import type { Config } from "../config/config.ts";
import { deriveGuestLoadout } from "../guests/access.ts";
import { withCallBlocks } from "../model/call-loadout.ts";
import { buildRunSystemPrompt, prepareSubject } from "../model/context.ts";
import {
  PROMPT_SNAPSHOT_ARGS,
  SHORT_CACHE_ENV,
  isolatedSettingsArgs,
  workerSettings,
} from "../model/direct-env.ts";
import { type FailureClass, classifyError } from "../model/failure-class.ts";
import { type InlineImage, prepareInlineImages } from "../model/inline-images.ts";
import {
  ensureMcpConfig,
  envelopeNeedsBrowser,
  sessionMcpConfig,
  toolEnv,
} from "../model/mcp-config.ts";
import { modelProfileForSession } from "../model/profile.ts";
import { promptFingerprint } from "../model/prompt-sections.ts";
import { trackTurnWorker } from "../model/turn-workers.ts";
import {
  disallowedBuiltinTools,
  hostAccess,
  pluginDirArgs,
  tierForSessionKey,
} from "../security/policy.ts";
import { type SessionKey, threadFromEnv } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import type { PlanAllowance, PlanTokens } from "../spend/ledger.ts";
import { aside } from "../util/aside.ts";
import { DEBUG, humanCount, humanMs, log, snippet } from "../util/log.ts";
import {
  type CompactionEvent,
  type IterationUsage,
  compactionFromEvent,
  contextAfterCompaction,
  contextTokens,
  iterationContextTokens,
} from "./auto-compact.ts";
import { HEALERS } from "./healers.ts";
import { logCompaction } from "./kept.ts";
import type { InjectResult } from "./mid-turn.ts";
import { WorkerPool } from "./pool.ts";
import {
  SESSION_SIZE_SOFT_LIMIT,
  TARGET_AFTER_COMPACT,
  compactSession,
  sessionFilePath,
} from "./session-compact.ts";
import { ensureSessionLink } from "./session-store.ts";
import { noteWorker } from "./worker-file.ts";
import {
  type ModelActivity,
  type WorkerResult,
  type WorkerSpawnArgs,
  type WorkerTurn,
  isUnsolicitedResult,
  modelActivityForBlock,
  stampTurnUuid,
  textDeltaForBlock,
} from "./worker.ts";

/**
 * Process-wide WorkerPool singleton. Constructed once on first use when
 * `config.claude.pool.enabled` is true; null otherwise. `getPool` is the
 * gateway — if it returns null, the runner falls back to spawn-per-turn.
 */
let workerPool: WorkerPool | null = null;
function getPool(config: Config): WorkerPool | null {
  if (!config.claude.pool.enabled) return null;
  if (!workerPool) {
    workerPool = new WorkerPool({
      maxWorkers: config.claude.pool.max_workers,
      idleEvictMs: config.claude.pool.idle_evict_ms,
      perTurnIdleMs: config.claude.timeout_seconds * 1000,
    });
    log.info("claude", "worker pool initialized", {
      max: config.claude.pool.max_workers,
      idleEvictMs: config.claude.pool.idle_evict_ms,
    });
  }
  return workerPool;
}

/** Test/shutdown helper: drain the pool and clear the singleton. */
export async function shutdownWorkerPool(): Promise<void> {
  if (!workerPool) return;
  await workerPool.stop();
  workerPool = null;
}

/** Show a message to the session's running turn (see mid-turn.ts), on
 *  whichever CLI is running it: a Codex turn takes it at its next hook call
 *  (src/codex/mid-turn.ts), a pool worker through its input. Any other turn
 *  keeps it parked for its end. */
export function injectIntoRunningTurn(sessionKey: SessionKey, text: string): InjectResult {
  return (
    injectIntoCodexTurn(sessionKey, text) ??
    workerPool?.inject(sessionKey, text) ?? { ok: false, reason: "no worker pool" }
  );
}

/** Show a message to the session's running turn and resolve true only once
 *  it joined that turn (see WorkerPool.injectAndConfirm). */
export function injectIntoRunningTurnAndConfirm(
  sessionKey: SessionKey,
  text: string,
): Promise<boolean> {
  let settle: (joined: boolean) => void = () => {};
  const joined = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  // A Codex turn open for the session is the one running: its answer stands.
  if (injectIntoCodexTurn(sessionKey, text, settle)) return joined;
  return workerPool?.injectAndConfirm(sessionKey, text) ?? Promise.resolve(false);
}

/** Probe: is a worker currently bound to this session? Used by compaction
 *  to defer JSONL rewrites while a live worker has the file open. */
export function hasResidentWorker(sessionKey: SessionKey): boolean {
  return workerPool?.hasWorker(sessionKey) ?? false;
}

/** Evict this session's warm worker (if any). Used by healers that
 *  rewrite the persisted session JSONL — the resident process holds the
 *  broken transcript in memory, so without an eviction the repair never
 *  takes effect for exactly the session that errored. */
export async function evictWarmWorker(sessionKey: SessionKey, reason: string): Promise<boolean> {
  if (!workerPool?.hasWorker(sessionKey)) return false;
  await workerPool.evict(sessionKey, reason);
  return true;
}

/** Read-only snapshot of pool internals. null if the pool has never been
 *  initialized (pool disabled or no turns yet). */
export function getWorkerPoolStats() {
  return workerPool?.getStats() ?? null;
}

/** True while any pooled worker is mid-turn. Background maintenance (e.g.
 *  the RadarOmega freshness restart) uses this to defer until quiet. */
export function isWorkerPoolBusy(): boolean {
  return workerPool?.anyBusy() ?? false;
}

/** A session transcript's size for the log, e.g. "4.1 MB"; "?" if unreadable. */
function transcriptSize(sandboxPath: string, sessionId: string): string {
  try {
    return `${(statSync(sessionFilePath(sandboxPath, sessionId)).size / 1e6).toFixed(1)} MB`;
  } catch {
    return "?";
  }
}

/**
 * When each session last needed the browser loadout. Kept in
 * `data/state/browser-sticky.json` as well: in memory alone, every restart of
 * the daemon forgot it, and the next link in each of those conversations
 * replaced its worker with one carrying the browser tools, a different tool
 * list at the front of the prompt and so a full cache rewrite (six restarts on
 * 2026-12-05 alone).
 */
const browserNeededAt = new Map<string, number>();
const BROWSER_STICKY_MS = 24 * 60 * 60_000;
let browserStickyFile: string | null = null;
/** What the file holds for each session, as last written. */
const browserSavedAt = new Map<string, number>();

/** Read the kept choices once, and keep writing them to `path`. */
export function keepBrowserChoicesIn(path: string, now = Date.now()): void {
  browserStickyFile = path;
  browserNeededAt.clear();
  browserSavedAt.clear();
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
    for (const [key, at] of Object.entries(saved)) {
      if (typeof at === "number" && now - at < BROWSER_STICKY_MS) {
        browserNeededAt.set(key, at);
        browserSavedAt.set(key, at);
      }
    }
  } catch {
    // None kept yet, or unreadable: start from nothing, as before.
  }
}

function saveBrowserChoices(now: number): void {
  if (!browserStickyFile) return;
  const live: Record<string, number> = {};
  for (const [key, at] of browserNeededAt) if (now - at < BROWSER_STICKY_MS) live[key] = at;
  browserSavedAt.clear();
  for (const [key, at] of Object.entries(live)) browserSavedAt.set(key, at);
  try {
    mkdirSync(dirname(browserStickyFile), { recursive: true });
    writeFileSync(`${browserStickyFile}.tmp`, JSON.stringify(live));
    renameSync(`${browserStickyFile}.tmp`, browserStickyFile);
  } catch (err) {
    log.warn("claude", "could not keep the browser choices", { error: (err as Error).message });
  }
}

/**
 * Whether this turn's worker should carry the browser loadout: when the turn
 * needs it, or when the session needed it within the last 24 hours. The warm
 * worker already kept it once it had it, but an evicted worker's successor
 * started without it, and the session's next link recycled it straight back
 * up, a cold spawn: 65 such recycles from 10-20 to 10-29, 37 of them in a
 * session that had needed the browser within the day before.
 */
export function stickyBrowser(sessionKey: string, needs: boolean, now = Date.now()): boolean {
  if (needs) {
    browserNeededAt.set(sessionKey, now);
    // Written when the kept copy is missing or an hour old, not every turn.
    const kept = browserSavedAt.get(sessionKey);
    if (kept === undefined || now - kept > 60 * 60_000) saveBrowserChoices(now);
    return true;
  }
  const last = browserNeededAt.get(sessionKey);
  return last !== undefined && now - last < BROWSER_STICKY_MS;
}

/**
 * Memory relief: evict the least recently used idle worker that has not
 * been used for ten minutes, so the conversation in progress keeps its warm
 * worker. Returns the evicted session, or null when none qualifies.
 */
export async function evictIdleWorkerForMemory(): Promise<string | null> {
  return workerPool?.evictLruIdle("memory pressure (lru)", 10 * 60_000) ?? null;
}

/** Force-evict every resident worker. Returns count evicted. The dashboard's
 *  "Flush pool" button; the memory governor evicts one at a time instead. */
export async function flushWorkerPool(): Promise<number> {
  if (!workerPool) return 0;
  return workerPool.flushAll("dashboard flush");
}

/** Inject Claude Code's `/compact` slash command into this session's warm
 *  worker, compacting the persistent JSONL in place. Returns null when there's
 *  no warm worker (cold sessions self-compact on first resume; nothing for us
 *  to do externally). See `WorkerPool.compactIfWarm` for the lock semantics. */
export async function compactWarmSession(
  sessionKey: SessionKey,
  signal?: AbortSignal,
): Promise<import("./worker.ts").WorkerResult | null> {
  if (!workerPool) return null;
  return workerPool.compactIfWarm(sessionKey, signal);
}

// Anchored to this module's location, mirroring persona.ts. See the rationale there.
const SESSIONS_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "persona",
  "sessions",
);

export type RunInput = {
  sessionKey: SessionKey;
  /** Already-built envelope text to feed as the user turn. */
  envelope: string;
  /** Earlier passes of this same inbound turn, for a revision that loses its Codex thread. */
  revisionHistory?: readonly string[];
  /** Pretty sender label used in system prompt ("Alex", "+15551234"). */
  senderLabel: string;
  /** Raw sender handle (for per-contact persona lookup). */
  senderHandle: string | null;
  /** Per-session scratch dir path. */
  sandboxPath: string;
  /**
   * The conversation's skill index for the system prompt (`skillIndexFor`,
   * src/skills/index-text.ts). The caller builds it: the model runtime sits
   * below skills in the layering. Required, so that a new place that starts
   * a turn has to decide; "" for a turn that should name no skills.
   */
  skillIndex: string;
  /**
   * Optional image paths to embed as multimodal content blocks on this
   * turn. Claude sees the pixels directly — no Read tool call required.
   * Used for inbound iMessage photos and for wake-ups that carry a
   * generated image (bg-job-done on generate_image).
   */
  images?: string[];
  /**
   * Depth of the inbound envelope this turn responds to. 0 = organic
   * iMessage; N = a relay arriving at depth N (see relay/relay.ts).
   * runModel records it for the session's turn (StateStore.setTurnDepth),
   * where the relay tools read it to cap loop chains at MAX_RELAY_DEPTH.
   */
  inboundDepth?: number;
  /**
   * The cron job whose firing started this turn, when one did. Recorded as
   * the turn starts, so the computer-use safety check knows the whole turn
   * was the job's even after a message arrives during it (runModel).
   */
  cronJob?: string;
  /**
   * Browser-intent hint computed by the caller from the INBOUND BODY
   * only (the user's actual new messages). When set, it replaces the
   * envelope-wide regex — which matched URLs in history lines and the
   * auto-fetched link block, flipping the worker's browser binding with
   * whatever scrolled through the history window (383 of the last 400
   * worker recycles were that flip). Undefined = legacy whole-envelope
   * heuristic (ghost fires, cron wake-ups).
   */
  browserHint?: boolean;
  /**
   * Fine-grained typing signal — true when the model is currently
   * producing user-facing text (a text content block, or a `send_message`
   * tool_use whose `text` input is streaming), false otherwise (thinking,
   * tool calls, tool results, between-block gaps, end of turn).
   *
   * May fire many times per turn; the caller (TypingSession) is
   * idempotent so flipping back and forth is safe and the right thing
   * to do — bubble appears only while text is flowing.
   */
  onTyping?: (active: boolean) => void;
  /** Structural model phase driven by streamed thinking, tool, and text blocks. */
  onActivity?: (activity: ModelActivity, detail?: string) => void;
  /** Text deltas from the active assistant block, in model stream order. */
  onTextDelta?: (text: string) => void;
  /**
   * Where this turn's own messages begin. A thread carried on after turns on
   * the other CLI is shown what was said meanwhile (src/model/thread-park.ts);
   * a turn that answers messages sets this to the first of them, so they are
   * not shown twice. Left out, the gap runs to now.
   */
  gapUntilMs?: number;
  /**
   * Codex only. Explicit immediate texts and messages from the CLI's message and
   * question tools, in order. Routine commentary stays out of this channel.
   * Both backends also support the harness's send_message tool.
   */
  onNote?: (text: string) => void;
  /** Liveness heartbeat — fired on every stream event from the subprocess.
   *  Callers holding the session lock wire this to SessionLocks.touch so an
   *  actively-working turn keeps its lease for as long as the work takes. */
  onHeartbeat?: () => void;
  /** Cancels this exact turn, including its active Claude/tool process tree. */
  signal?: AbortSignal;
  /**
   * Start a new model session instead of resuming the stored one (see
   * resumeIdFor). runModel sets it on a provider switch, whose stored thread
   * belongs to the other CLI. Nothing else starts fresh: a persona edit
   * resumes, and compaction runs in place on the warm worker.
   */
  freshSession?: boolean;
  /**
   * Run in a model session of its own: a scheduled job set to a fresh
   * context (P6-5, `schedule_reminder` context "fresh"). It never resumes the
   * conversation's session, never becomes it, and leaves the conversation's
   * warm worker, kept subject text, browser choice and error record alone.
   * Its tools still act for the conversation (same session key, same
   * sandbox), so what it sends goes to the chat.
   */
  ownSession?: boolean;
  /** Start the worker this turn would use and stop there: no model call. */
  prepareOnly?: boolean;
  /**
   * Guest-access tier for this session's sender, resolved by the turn
   * pipeline (src/guests/access.ts). Present ⇒ the worker gets the guest
   * loadout: core MCP server only (no integrations/radaromega/browser),
   * EDMUND_SESSION_TIER in the tool env (the MCP server registers a
   * reduced tool set), filesystem built-ins disallowed, and — for keyed
   * guests — the campaign context appended to the system prompt. A
   * campaign with loadout "allowlisted" keeps the campaign context but runs
   * with the allowlisted DM loadout.
   * Undefined = full loadout, byte-identical to before guest access.
   */
  guest?: {
    tier: "keyed-guest" | "vouched";
    campaignKey: string | null;
    campaignContextPath: string | null;
    loadout: "guest" | "allowlisted";
  };
};

/**
 * The stored session to resume, or null for a fresh one. Only an explicit
 * `freshSession` request starts fresh; a persona edit resumes, because the
 * new prompt arrives with the next process either way. A run in a session of
 * its own (`ownSession`) never resumes the conversation's.
 */
export function resumeIdFor(
  existing: { claudeSessionId: string | null } | null | undefined,
  freshSession: boolean,
  ownSession = false,
): string | null {
  return freshSession || ownSession ? null : (existing?.claudeSessionId ?? null);
}

export type RunUsage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  /** Per-API-call usage — one entry per model round-trip in the turn's
   *  tool loop. The top-level fields above SUM these entries. */
  iterations?: IterationUsage[];
};

export type RunResult =
  | {
      ok: true;
      reply: string;
      claudeSessionId: string;
      usage?: RunUsage;
      /** Real context size of the turn — the largest single API call since
       *  the last compaction, measured from streamed assistant-event usage
       *  (fallback: contextTokens(usage)). Feed THIS to shouldCompact. */
      contextTokens?: number;
      /** The first call since the last compaction, or of the turn. */
      firstCallContextTokens?: number;
      /** Compactions during the turn, oldest first. Each was already stamped
       *  on the session as it arrived (runClaude's onCompaction). */
      compactions?: CompactionEvent[];
      /** The CLI's running total for the whole model session, carried across
       *  process restarts. Not this turn's cost: see recordSpend. */
      totalCostUsd?: number;
      /** The CLI process was started with --resume. */
      resumedProcess?: boolean;
      /** A run on a plan (Codex): this turn's own tokens, and the plan's
       *  meter after it. Its dollars are not known and stay unset. */
      planTokens?: PlanTokens;
      planAllowance?: PlanAllowance;
    }
  | { ok: false; error: string; claudeSessionId?: string };

export { modelProfileForSession } from "../model/profile.ts";

export async function runClaude(
  rawInput: RunInput,
  config: Config,
  store: StateStore,
): Promise<RunResult> {
  // Guest-loadout safety net: when the caller didn't resolve a tier (the
  // recovery turn, cron fires, anything but the live turn pipeline), derive
  // it here so a guest session can NEVER be invoked with the full loadout.
  // "blocked" (revoked admission — expired campaign, kill switch) refuses
  // the turn outright instead of picking a loadout for it.
  let input = rawInput;
  if (!input.guest) {
    const derived = deriveGuestLoadout(input.sessionKey, config);
    if (derived === "blocked") {
      log.info("claude", "guest session blocked — turn refused", {
        session: input.sessionKey,
      });
      return { ok: false, error: "guest access revoked for this session; turn refused" };
    }
    if (derived) input = { ...input, guest: derived };
  }
  const existing = store.getSession(input.sessionKey);
  // Persona edits. The system prompt is a spawn argument
  // (--append-system-prompt), rebuilt on every process start, --resume
  // included, because the spawn passes --system-prompt-snapshot off (see
  // PROMPT_SNAPSHOT_ARGS). So an edit reaches a cold resume on its next turn,
  // and a warm worker when the pool recycles it.
  //
  // This used to log "cold-spawn this turn" and "fresh session id", and clear
  // the stored id. The spawn below still resumed the id it had read before
  // the clear (all 636 logged events resumed or reused a warm worker), so the
  // log described a fresh start that never happened. It records the edit and
  // nothing more.
  const currentFingerprint = promptFingerprint(input.sessionKey, config, {
    guest: input.guest != null,
  });
  const personaChanged =
    existing?.systemPromptHash != null && existing.systemPromptHash !== currentFingerprint;
  if (
    !input.prepareOnly &&
    existing?.claudeSessionId &&
    existing.systemPromptHash != null &&
    existing.systemPromptHash !== currentFingerprint
  ) {
    const warm = getPool(config)?.currentRebindKey(input.sessionKey) != null;
    log.info("claude", "persona edited since this session last ran", {
      session: input.sessionKey,
      resumes: existing.claudeSessionId.slice(0, 8),
      new_prompt: warm ? "when the warm worker is recycled" : "this turn",
      warm,
      old_hash: existing.systemPromptHash.slice(0, 8),
      new_hash: currentFingerprint.slice(0, 8),
    });
  }
  // Stamp the current fingerprint as the baseline for next turn. For
  // brand-new sessions where the row doesn't exist yet, this is a no-op
  // (UPDATE finds nothing); the row will be created by upsertSession in
  // turn.ts after the spawn, and the next turn will stamp then.
  const own = input.ownSession === true;
  if (!own && existing && existing.systemPromptHash !== currentFingerprint) {
    // Starting a worker ahead is not a turn, so it moves no baseline.
    if (!input.prepareOnly) store.setSystemPromptHash(input.sessionKey, currentFingerprint);
  }
  // A fresh session is started only when the caller asks for one (runModel
  // does on a provider switch). Everything below resumes this id, so it is
  // the one place that decides.
  const resumeId = resumeIdFor(existing, input.freshSession === true, own);
  const mcpConfigs = ensureMcpConfig(config);
  // Pick the lighter mcp config (no chrome-devtools) by default; switch to
  // the browser-enabled one only when the turn looks like it'll need it.
  // Saves ~500-1500ms of Puppeteer cold-start on the ~70% of turns that
  // never touch a browser tool. The rebindKey below carries this choice so
  // a session that's been doing browser work stays warm-bound to a browser
  // worker across follow-ups.
  //
  // STICKY, UPGRADE-ONLY: if this session's warm worker already carries
  // the browser loadout, keep it for non-browser turns too — recycling
  // down throws away the warm Chrome AND the cached prompt prefix, then
  // the next URL recycles back up. Downgrade happens naturally when the
  // worker is idle-evicted.
  if (!browserStickyFile) {
    keepBrowserChoicesIn(join(config.paths.data_dir, "state", "browser-sticky.json"));
  }
  const browserWanted = input.browserHint ?? envelopeNeedsBrowser(input.envelope);
  let needsBrowser = own ? browserWanted : stickyBrowser(input.sessionKey, browserWanted);
  if (
    !own &&
    !needsBrowser &&
    getPool(config)?.currentRebindKey(input.sessionKey)?.includes("browser=1")
  ) {
    needsBrowser = true;
  }
  // Guest sessions never get the chrome-devtools loadout, whatever the
  // envelope looks like — their mcp config is the core server alone.
  const isGuest = input.guest != null && input.guest.loadout !== "allowlisted";
  if (isGuest) needsBrowser = false;
  // The tier's shared loadout, plus whatever this person connected for
  // themselves; nobody else's turns load those (sessionMcpConfig).
  const loadout = isGuest
    ? { path: mcpConfigs.guest, connections: "" }
    : sessionMcpConfig(config, mcpConfigs, {
        tier: tierForSessionKey(config, input.sessionKey),
        browser: needsBrowser,
        sessionKey: input.sessionKey,
      });
  const mcpConfigPath = loadout.path;
  const profile = modelProfileForSession(input.sessionKey, config);

  // The person or group text, kept still while the cache is alive; what was
  // added to the file since rides at the top of this turn's envelope. After
  // the browser choice above, which reads the envelope as the person wrote it.
  // A run in its own session renders the live file and keeps nothing: the
  // kept text and its notes belong to the conversation's own prompt.
  const subject = own
    ? null
    : prepareSubject(input, config, {
        warm: getPool(config)?.currentRebindKey(input.sessionKey) != null,
        personaChanged,
      });
  if (subject?.notesBlock)
    input = { ...input, envelope: `${aside(subject.notesBlock)}\n\n${input.envelope}` };
  if (subject) {
    log.info("claude", "prompt", {
      session: input.sessionKey,
      hash: subject.hash.slice(0, 8),
      subject: subject.mode,
      ...(subject.reason ? { reason: subject.reason } : {}),
      age_min: subject.ageMin,
      ...(subject.changesTold > 0 ? { changes_told: subject.changesTold } : {}),
      ...(subject.notesBlock ? { new_notes_bytes: Buffer.byteLength(subject.notesBlock) } : {}),
    });
  }

  // Prep multimodal attachments first — if any succeed, switch the Claude
  // input format from plain text to stream-json so we can pass image blocks
  // alongside the envelope text. Fall back to text-only when the list is
  // empty (or nothing survived prep, e.g. all files oversize/unsupported).
  const inlineCacheDir = join(input.sandboxPath, ".inline-images");
  if (input.images && input.images.length > 0) mkdirSync(inlineCacheDir, { recursive: true });
  const inlineImages = input.images ? await prepareInlineImages(input.images, inlineCacheDir) : [];
  // The legacy spawn-per-turn path uses `--input-format text` when there are
  // no inline images (cheaper, simpler payload). The pool path can't use
  // text mode: `claude -p --input-format text` waits for stdin EOF before
  // processing, but a resident worker holds stdin open for the next turn,
  // so a text-mode worker would sit forever waiting for EOF. Force
  // stream-json input whenever the pool is on; that lets a single process
  // serve many user events on stdin (verified by the spike).
  const poolOn = config.claude.pool.enabled;
  const useStreamJsonInput = inlineImages.length > 0 || poolOn;

  const baseArgs: string[] = [
    "-p",
    "--output-format",
    "stream-json",
    "--input-format",
    useStreamJsonInput ? "stream-json" : "text",
    "--verbose",
    // Partial-message events let us track exactly when the model is
    // generating user-facing text (vs thinking / tool calls / tool
    // results). The typing bubble lights up on `content_block_start` for
    // text or send_message tool_use, and goes dark on any other block
    // start or on `content_block_stop`. See worker.ts / runProcess.
    "--include-partial-messages",
    // Echo each message we write, stamped with our uuid: the echo marks where
    // our turn starts, so a result from a turn the CLI started by itself (a
    // resumed session replaying a killed background shell) is not taken as
    // ours. See isUnsolicitedResult. Stream-json input only.
    ...(useStreamJsonInput ? ["--replay-user-messages"] : []),
    "--permission-mode",
    "bypassPermissions",
    // Workers must not spawn Claude Code subagents — the harness has its own
    // agent system (start_job) with tracking and completion
    // events. This replaces the old ~/.claude/settings.json `Deny(Task)`
    // rule, which was malformed (matched no tool) and only produced stderr
    // warnings on every worker spawn.
    //
    // Guest sessions additionally lose every filesystem/shell built-in:
    // nothing else limits what those tools touch, so a guest-prompted
    // injection could otherwise read anything on this Mac. Inbound images
    // still work (they're inlined as content
    // blocks) and web/generation/voice tools stay. ToolSearch stays too —
    // it's how deferred MCP schemas load.
    //
    // On a live call the tools that block for seconds are off too, so slow
    // work goes to background agents while Edmund keeps talking
    // (model/call-loadout.ts). This list is in the rebind key, so the worker is
    // respawned as a call starts and again after it ends.
    "--disallowedTools",
    withCallBlocks(disallowedBuiltinTools(hostAccess(config), isGuest), input.sessionKey, config),
    "--model",
    profile.model,
    "--effort",
    profile.effort,
    "--mcp-config",
    mcpConfigPath,
    // Load ONLY the servers in the chosen config file — do not inherit
    // user/project-scoped MCP servers from ~/.claude.json. A server the
    // operator registered for their own Claude Code never reaches a worker.
    // Deterministic regardless of cwd / registration scope.
    "--strict-mcp-config",
    // The operator's CLAUDE.md files, auto-memory and plugins stay out. A
    // conversation worker runs two kinds of hook: one puts the chat's own
    // messages back after every compaction (post-compact-thread.ts), and the
    // watch's see every tool call before and after it runs (src/watch/).
    ...isolatedSettingsArgs(workerSettings(config.paths.data_dir, input.sessionKey)),
    ...PROMPT_SNAPSHOT_ARGS,
    ...pluginDirArgs(config.claude.plugin_dirs, hostAccess(config), isGuest),
    "--append-system-prompt",
    buildRunSystemPrompt(subject ? { ...input, subjectText: subject.text } : input, config),
  ];

  const env = toolEnv(
    config,
    input.sessionKey,
    input.sandboxPath,
    isGuest ? (input.guest?.tier ?? null) : null,
  );
  if (own) Object.assign(env, SHORT_CACHE_ENV, { EDMUND_FRESH_RUN: crypto.randomUUID() });
  const timeoutMs = config.claude.timeout_seconds * 1000;
  const stdinPayload = useStreamJsonInput
    ? buildStreamJsonInput(input.envelope, inlineImages)
    : input.envelope;
  // Only log when there's actually multimodal content. With the pool on,
  // useStreamJsonInput is always true (see comment above) — emitting on
  // every turn produced 487 "images=0 sources=[]" no-op lines in the
  // sample log window. Keep the line for image-bearing turns where it
  // carries real info.
  if (inlineImages.length > 0) {
    log.info("claude", "multimodal input", {
      session: input.sessionKey,
      images: inlineImages.length,
      sources: inlineImages.map((i) => i.sourcePath),
    });
  }

  // Redirect Claude Code's per-project session dir (normally under ~/.claude)
  // into persona/sessions/ so transcripts live with the rest of the harness.
  ensureSessionLink(input.sandboxPath, SESSIONS_ROOT);

  // Bad persisted tool ids (provider-translated "Bash:0" style) are now
  // repaired REACTIVELY — the `bad_tool_ids` healer runs the rewrite when
  // the API actually rejects one, then evicts the warm worker so the fix
  // takes effect. The unconditional pre-resume walk that lived here read
  // and parsed the full session JSONL on every turn (~420ms of blocked
  // event loop at 200MB) and found zero bad ids in production; with the
  // pool on it was also ineffective for warm sessions, whose resident
  // process never re-reads the file.

  // Cold spawns ALWAYS use a fresh random UUID. The old design used a
  // deterministic id from `deriveSessionId(sessionKey)` so the JSONL was
  // stable across restarts without state.db. But that created a class of
  // bugs: any time the session id was force-cleared (operator SQL,
  // post-compact, persona invalidation, fresh DB) and the prior JSONL
  // was still on disk, the cold spawn collided with itself and
  // `coldStartWithCollisionFallback` silently `--resume`'d the stale
  // file — defeating every compact and every prompt invalidation.
  // Random UUIDs avoid the collision entirely; resume-ability comes from
  // the claude_session_id we persist after a successful cold spawn.
  const derivedId = crypto.randomUUID();
  if (input.freshSession === true) {
    log.info("claude", "fresh session id (cold start)", {
      session: input.sessionKey,
      new_id: derivedId.slice(0, 8),
      reason: "fresh session requested",
    });
  }

  // Pool-routed path: when the resident worker pool is enabled, attempts
  // go through the pool. Healer + cold-start logic is mirrored from the
  // legacy spawn-per-turn path below so the failure-recovery behavior is
  // identical regardless of execution mode. The pool decides whether the
  // worker is fresh or reused.
  // A run in its own session never takes or replaces the conversation's
  // warm worker: it is one process, started and ended here.
  const pool = own ? null : getPool(config);
  if (pool) {
    return runViaPool({
      input,
      config,
      store,
      pool,
      baseArgs,
      env,
      stdinPayload,
      useStreamJsonInput,
      needsBrowser,
      connections: loadout.connections,
      subjectHash: subject?.hash.slice(0, 8) ?? "-",
      derivedId,
      existingSessionId: resumeId,
    });
  }

  // Only a resident worker can be started ahead of its turn.
  if (input.prepareOnly) return { ok: true, reply: "", claudeSessionId: derivedId };

  // A compaction inside a run of its own is that run's, not the conversation's.
  const onCompaction = own ? undefined : compactionStamper(input.sessionKey, store);
  const legacyOnTyping = (active: boolean) => {
    try {
      input.onTyping?.(active);
    } catch (err) {
      log.warn("claude", "onTyping threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const legacyOnActivity = (activity: ModelActivity, detail?: string) => {
    try {
      input.onActivity?.(activity, detail);
    } catch (err) {
      log.warn("claude", "onActivity threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const legacyOnTextDelta = (text: string) => {
    try {
      input.onTextDelta?.(text);
    } catch (err) {
      log.warn("claude", "onTextDelta threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const attempt = async (sessionArgs: string[]): Promise<RunResult> =>
    runProcess(
      [...baseArgs, ...sessionArgs],
      stdinPayload,
      env,
      timeoutMs,
      legacyOnTyping,
      legacyOnActivity,
      legacyOnTextDelta,
      input.signal,
      input.onHeartbeat,
      onCompaction,
    );

  // Happy path: resume the prior Claude session if we have one. Preventive
  // compaction is deferred to AFTER the turn so it never lands on the
  // user-visible latency path — the current turn succeeds even at the soft
  // limit; only the *next* turn risks hitting the hard limit, and the
  // post-turn pass takes care of that. See `schedulePostTurnCompact` below.
  if (resumeId) {
    const result = await attempt(["--resume", resumeId]);
    if (result.ok) {
      store.clearError(input.sessionKey);
      // Fire-and-forget: the next turn won't start until handleBatchInner
      // finishes its sendDeliver, so this has time to complete off the hot
      // path. setImmediate so we don't block the return either.
      setImmediate(() =>
        maybePreventiveCompact(input.sandboxPath, result.claudeSessionId, input.sessionKey),
      );
      return result;
    }
    if (input.signal?.aborted) return result;

    // Classify and apply the matching healer + retry once. The recovery
    // sweeper handles the out-of-band case (no retry happened, daemon
    // crashed mid-turn, etc.) so we don't need a second retry layer here.
    const cls = classifyError(result.error);
    store.recordError(input.sessionKey, cls, Date.now());
    const healer = inBandHealer(cls);
    if (healer) {
      try {
        const heal = await healer(input.sessionKey, {
          state: store,
          sandboxPath: input.sandboxPath,
        });
        log.info("claude", "in-band heal", {
          session: input.sessionKey,
          err_class: cls,
          ok: heal.ok,
          changed: heal.changed,
          detail: heal.detail,
        });
        if (heal.ok && cls === "stale_session_id") {
          // Healer just cleared claudeSessionId. Cold-start.
          return coldStartWithCollisionFallback(attempt, derivedId);
        }
        if (heal.ok && heal.changed) {
          const retry = await attempt(["--resume", resumeId]);
          if (retry.ok) {
            store.clearError(input.sessionKey);
            return retry;
          }
          return retry;
        }
      } catch (err) {
        log.warn("claude", "in-band heal threw", {
          session: input.sessionKey,
          err: (err as Error).message,
        });
      }
    }
    return result;
  }

  const cold = await coldStartWithCollisionFallback(attempt, derivedId);
  if (input.signal?.aborted || own) return cold;
  if (cold.ok) {
    store.clearError(input.sessionKey);
    setImmediate(() =>
      maybePreventiveCompact(input.sandboxPath, cold.claudeSessionId, input.sessionKey),
    );
  } else {
    store.recordError(input.sessionKey, classifyError(cold.error), Date.now());
  }
  return cold;
}

/**
 * Pool-routed execution path. Mirrors the legacy runProcess path's
 * resume/cold-start/healer logic, but every "attempt" goes through the
 * WorkerPool — which decides whether to reuse a warm worker or spawn one.
 *
 * The trick: per the spike, `claude -p --input-format stream-json` accepts
 * MULTIPLE user events on stdin and reuses the underlying session, with
 * Anthropic prompt caching kicking in across turns within the same worker.
 * So once a worker is warm, subsequent turns are dramatically faster — the
 * cold-start cost is amortized across the entire conversation.
 *
 * On error → healer succeeds → we recycle the worker (since healing usually
 * mutates the on-disk session JSONL, which the worker has open). The pool's
 * `evict` shuts the worker down cleanly; the next `run()` call respawns.
 */
async function runViaPool(args: {
  input: RunInput;
  config: Config;
  store: StateStore;
  pool: WorkerPool;
  baseArgs: string[];
  env: Record<string, string>;
  stdinPayload: string;
  useStreamJsonInput: boolean;
  needsBrowser: boolean;
  /** Which of the person's own servers the mcp-config holds (sessionMcpConfig). */
  connections: string;
  /** The kept subject text's hash (prepareSubject), "-" when there is none. */
  subjectHash: string;
  derivedId: string;
  existingSessionId: string | null;
}): Promise<RunResult> {
  const {
    input,
    store,
    pool,
    baseArgs,
    env,
    stdinPayload,
    useStreamJsonInput,
    needsBrowser,
    connections,
    subjectHash,
    derivedId,
  } = args;
  // Forward typing signals directly. The pool path may attempt multiple
  // times (resume → heal → retry); each attempt's typing transitions are
  // valid signals for the caller, no de-dup needed.
  const onTyping = (active: boolean) => {
    try {
      input.onTyping?.(active);
    } catch (err) {
      log.warn("claude", "onTyping threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const onActivity = (activity: ModelActivity, detail?: string) => {
    try {
      input.onActivity?.(activity, detail);
    } catch (err) {
      log.warn("claude", "onActivity threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const onTextDelta = (text: string) => {
    try {
      input.onTextDelta?.(text);
    } catch (err) {
      log.warn("claude", "onTextDelta threw", {
        session: input.sessionKey,
        err: (err as Error).message,
      });
    }
  };
  const payload: WorkerTurn = {
    stdinPayload,
    onTyping,
    onActivity,
    onTextDelta,
    // No try/catch wrapper: SessionLocks.touch never throws, and the worker
    // guards the call site anyway (it fires on every stdout chunk).
    onHeartbeat: input.onHeartbeat,
    onCompaction: compactionStamper(input.sessionKey, store),
    signal: input.signal,
  };

  // The rebind key locks in spawn-time properties. If any of these change,
  // the worker can't be reused — the pool will recycle it. Per-turn things
  // that DON'T appear here (envelope text, the user's message, the sender
  // identity in groups) flow through stdin events into the warm worker.
  //
  // Sender deliberately not in the rebind key: the system prompt is built
  // session-stably (see buildSystemPrompt — group prompts omit sender; DM
  // sender is constant). Including it would force a rebind every time a
  // different group member talked, defeating the pool's whole point.
  const rebindKey = [
    input.sandboxPath,
    // No relay depth here: runModel records it per turn, so a relay into a
    // session reuses its warm worker (each relay used to cost two cold spawns,
    // one in and one back out).
    `images=${useStreamJsonInput ? "stream-json" : "text"}`,
    // Browser MCP set is part of the worker's spawn-time mcp-config — different
    // selection means a different child-process tree, so it must rebind. Once
    // a session goes browser=true, subsequent browser turns reuse the warm
    // Chrome connection (the real win); non-browser turns will rebind to the
    // lighter config, which is a one-time cost.
    `browser=${needsBrowser ? "1" : "0"}`,
    // The person's own connected servers are in the spawn-time mcp-config
    // too. A sign-in that just landed changes this, so the next turn gets a
    // worker that has the new server instead of a warm one that does not.
    `conn=${connections}`,
    // Guest tier + campaign are spawn-time properties (mcp config, tool
    // env, system prompt). A handle promoted guest→allowlisted — or a
    // campaign swap — must recycle the worker, not inherit the old loadout.
    `guest=${input.guest ? `${input.guest.tier}:${input.guest.loadout}:${input.guest.campaignKey ?? ""}` : "0"}`,
    // A flip of [security].model_host_access must respawn: the disallowed
    // tool list is fixed at spawn time.
    `host=${baseArgs[baseArgs.indexOf("--disallowedTools") + 1] ?? "?"}`,
    `model=${baseArgs[baseArgs.indexOf("--model") + 1] ?? "?"}`,
    `effort=${baseArgs[baseArgs.indexOf("--effort") + 1] ?? "?"}`,
    // The kept subject text is in the system prompt. It changes only when a
    // line the model was shown is gone from the file, or when no worker is
    // left to keep it (subject-freeze.ts), so this recycles a warm worker for
    // a correction and for nothing else.
    `subj=${subjectHash}`,
  ].join("|");

  const perTurnIdleMs = args.config.claude.timeout_seconds * 1000;

  const spawnFor = (sessionArgs: string[]): WorkerSpawnArgs => ({
    argv: [...baseArgs, ...sessionArgs],
    env,
    cwd: input.sandboxPath,
    perTurnIdleMs,
    sessionKey: input.sessionKey,
  });

  const attempt = async (sessionArgs: string[]): Promise<RunResult> => {
    const res = await pool.run({
      sessionKey: input.sessionKey,
      rebindKey,
      spawn: spawnFor(sessionArgs),
      payload,
    });
    return workerResultToRunResult(res);
  };

  if (input.prepareOnly) {
    const thread = args.existingSessionId
      ? ["--resume", args.existingSessionId]
      : ["--session-id", derivedId];
    pool.prepare({ sessionKey: input.sessionKey, rebindKey, spawn: spawnFor(thread) });
    return { ok: true, reply: "", claudeSessionId: thread[1]! };
  }

  // Resume the prior session if we have one. (Reusing a warm worker means
  // `--resume` is paid only on the FIRST turn of that worker's life.)
  if (args.existingSessionId) {
    if (!pool.hasWorker(input.sessionKey)) {
      // What the cold spawn about to happen has to load: the worker's own
      // "cold start" line then says how long it took.
      log.info("claude", "cold resume", {
        session: input.sessionKey,
        transcript: transcriptSize(input.sandboxPath, args.existingSessionId),
      });
    }
    const result = await attempt(["--resume", args.existingSessionId]);
    if (result.ok) {
      store.clearError(input.sessionKey);
      // Compaction is deferred until the worker is evicted — see the
      // pool.evict path. Running it now would race with the worker's open
      // file handle on the session JSONL.
      return result;
    }
    if (input.signal?.aborted) return result;

    const cls = classifyError(result.error);
    store.recordError(input.sessionKey, cls, Date.now());
    const healer = inBandHealer(cls);
    if (healer) {
      try {
        const heal = await healer(input.sessionKey, {
          state: store,
          sandboxPath: input.sandboxPath,
        });
        log.info("claude", "in-band heal (pool)", {
          session: input.sessionKey,
          err_class: cls,
          ok: heal.ok,
          changed: heal.changed,
          detail: heal.detail,
        });
        if (heal.ok && heal.changed) {
          // The healer mutated on-disk state; the warm worker is now
          // stale. Recycle it so the retry gets a fresh process.
          await pool.evict(input.sessionKey, "post-heal recycle");
        }
        if (heal.ok && cls === "stale_session_id") {
          return coldStartViaPool(attempt, derivedId);
        }
        if (heal.ok && heal.changed) {
          const retry = await attempt(["--resume", args.existingSessionId]);
          if (retry.ok) store.clearError(input.sessionKey);
          return retry;
        }
      } catch (err) {
        log.warn("claude", "in-band heal threw (pool)", {
          session: input.sessionKey,
          err: (err as Error).message,
        });
      }
    }
    return result;
  }

  const cold = await coldStartViaPool(attempt, derivedId);
  if (input.signal?.aborted) return cold;
  if (cold.ok) store.clearError(input.sessionKey);
  else store.recordError(input.sessionKey, classifyError(cold.error), Date.now());
  return cold;
}

/**
 * The healer a failed resume may apply before retrying that same resume. A
 * refused thread gets none: the retry would re-send the history that was
 * judged and be refused again. runModel forgets that thread instead
 * (dropRefusedThread) and recovery answers on a fresh one.
 */
export function inBandHealer(cls: FailureClass) {
  return cls === "thread_refused" ? null : HEALERS[cls];
}

async function coldStartViaPool(
  attempt: (args: string[]) => Promise<RunResult>,
  derivedId: string,
): Promise<RunResult> {
  const result = await attempt(["--session-id", derivedId]);
  if (result.ok) return result;
  if (isSessionInUseError(result.error)) {
    log.warn("claude-pool", "derived session already on disk; resuming", {
      session_id: derivedId,
    });
    return attempt(["--resume", derivedId]);
  }
  return result;
}

/**
 * Record a compaction on the session the moment its boundary arrives. Recall
 * reads this as the edge of what the model can still see verbatim, and every
 * turn runs through runClaude, so stamping here covers live, cron, proactive
 * and recovery turns alike. The harness's own /compact is stamped by turn.ts
 * when it returns.
 */
function compactionStamper(
  sessionKey: SessionKey,
  store: StateStore,
): (c: CompactionEvent) => void {
  return (c) => store.markCompacted(sessionKey, c.atMs);
}

function workerResultToRunResult(r: WorkerResult): RunResult {
  if (r.ok) {
    return {
      ok: true,
      reply: r.reply,
      claudeSessionId: r.claudeSessionId,
      usage: r.usage,
      contextTokens: r.contextTokens,
      firstCallContextTokens: r.firstCallContextTokens,
      compactions: r.compactions,
      totalCostUsd: r.totalCostUsd,
      resumedProcess: r.resumedProcess,
    };
  }
  return { ok: false, error: r.error, claudeSessionId: r.claudeSessionId };
}

function maybePreventiveCompact(
  sandboxPath: string,
  sessionId: string,
  sessionKey: SessionKey,
): void {
  // A resident worker has the session JSONL open for append; rewriting it
  // mid-flight risks a race where the worker writes a partial line over
  // freshly compacted state. Skip — the pool's eviction path is the right
  // place to compact, and an idle worker will be evicted within ~10 min.
  if (hasResidentWorker(sessionKey)) {
    log.debug("claude", "skipping compact: worker resident", { session: sessionKey });
    return;
  }
  try {
    const path = sessionFilePath(sandboxPath, sessionId);
    const result = compactSession(path, TARGET_AFTER_COMPACT);
    if (result.changed) {
      log.info("claude", "session compacted (preventive)", {
        session: sessionKey,
        before: result.beforeBytes,
        after: result.afterBytes,
        images_compacted: result.imagesCompacted,
        total_images: result.totalImages,
      });
    } else if (result.beforeBytes > SESSION_SIZE_SOFT_LIMIT) {
      // File is over the soft limit but compactSession didn't change
      // anything (e.g. it's already below TARGET_AFTER_COMPACT, or there
      // are no compactable images). Nothing to do.
    }
  } catch (err) {
    log.warn("claude", "preventive compact failed", {
      session: sessionKey,
      err: (err as Error).message,
    });
  }
}

async function coldStartWithCollisionFallback(
  attempt: (args: string[]) => Promise<RunResult>,
  derivedId: string,
): Promise<RunResult> {
  const result = await attempt(["--session-id", derivedId]);
  if (result.ok) return result;
  if (isSessionInUseError(result.error)) {
    // A prior run created this session on disk but errored before we could
    // persist the id. Pick up where it left off instead of colliding.
    log.warn("claude", "derived session already on disk; resuming", {
      session_id: derivedId,
    });
    return attempt(["--resume", derivedId]);
  }
  return result;
}

function isSessionInUseError(msg: string): boolean {
  return /already in use/i.test(msg);
}

type ContentBlock =
  | { type: "text"; text?: string }
  | { type: "tool_use"; id?: string; name?: string; input?: unknown }
  | { type: "tool_result"; tool_use_id?: string; content?: unknown; is_error?: boolean }
  | { type: string; [k: string]: unknown };

/** Model/provider Claude Code reports for the `result` log line. */
function formatModel(model: string): Record<string, unknown> {
  if (!model) return {};
  return { model, provider: "anthropic" };
}

type ClaudeEvent =
  | { type: "system"; subtype: "init"; session_id: string; model?: string }
  | { type: "system"; subtype: "compact_boundary"; compact_metadata?: unknown }
  | {
      type: "assistant";
      message: { content: Array<ContentBlock>; model?: string; usage?: RunUsage };
      /** Set on in-process subagent streams — their usage describes the
       *  subagent's context, not this session's. */
      parent_tool_use_id?: string | null;
    }
  | {
      type: "user";
      message: { content: Array<ContentBlock> };
      isReplay?: boolean;
      uuid?: string;
    }
  | {
      type: "result";
      subtype: "success" | "error";
      result?: string;
      is_error?: boolean;
      num_turns?: number;
      usage?: {
        input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
        output_tokens?: number;
        /** Per-API-call usage; the top-level fields sum these. */
        iterations?: IterationUsage[];
      };
      total_cost_usd?: number;
    }
  | {
      type: "stream_event";
      event: {
        type: string;
        content_block?: { type: string; name?: string };
        delta?: { type?: string; text?: string };
      };
    };

function runProcess(
  args: string[],
  input: string,
  env: Record<string, string>,
  timeoutMs: number,
  onTyping?: (active: boolean) => void,
  onActivity?: (activity: ModelActivity, detail?: string) => void,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal,
  onHeartbeat?: () => void,
  onCompaction?: (c: CompactionEvent) => void,
): Promise<RunResult> {
  // Same guard as the resident worker: only a result after our message's
  // echo is ours (text-mode input has no echo; see isUnsolicitedResult).
  const stamped = stampTurnUuid(input);
  let echoed = false;
  return new Promise((resolve) => {
    // cwd = sandbox: relative paths the model writes default into the
    // session's own directory. Absolute paths are not confined; see
    // disallowedBuiltinTools for what is.
    const cwd = env.EDMUND_SANDBOX_PATH;
    const sessionKey = threadFromEnv(env) || "?";
    const resumeArg = args.indexOf("--resume");
    const isResume = resumeArg !== -1;
    const started = Date.now();
    log.info("claude", "spawn", {
      session: sessionKey,
      mode: isResume ? "resume" : "cold",
      sessionId: isResume ? args[resumeArg + 1] : undefined,
      input_chars: input.length,
    });
    log.debug("claude", "spawn args", { argv: args });
    const proc = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: noteWorker(args, env, cwd),
      cwd,
      detached: true,
    });
    trackTurnWorker(proc, sessionKey);
    let stdout = "";
    let stderr = "";
    let sessionId = "";
    let lastAssistantText = "";
    let respModel = "";
    let settled = false;
    let toolUseCount = 0;
    let maxCallContextTokens = 0;
    let firstCallContextTokens = 0;
    const compactions: CompactionEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      terminateProcessTree(proc.pid, "SIGTERM");
      resolve(r);
    };
    const onAbort = () => {
      const reason =
        typeof signal?.reason === "string" && signal.reason.trim()
          ? signal.reason.trim().slice(0, 160)
          : "superseded by user";
      finish({
        ok: false,
        error: `turn interrupted: ${reason}`,
        claudeSessionId: sessionId || undefined,
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    // Idle timeout: the timer is reset every time we see stdout activity
    // (any streamed event from the model). A long-but-active turn — e.g. a
    // tool call doing a multi-minute investigation — stays alive; only a
    // truly hung process (no events for `timeoutMs`) gets killed.
    const armIdleTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () =>
          finish({ ok: false, error: `idle timeout after ${timeoutMs}ms (no stream activity)` }),
        timeoutMs,
      );
    };
    armIdleTimer();

    // Typing state machine, driven by content_block_start/stop events the
    // CLI emits when `--include-partial-messages` is on. Matches the rule
    // used by the resident-worker path: typing ON only while the model
    // is actively producing user-facing text (a text block, or a
    // `send_message` tool_use whose text input is streaming). Idempotent
    // — onTyping is only fired on actual transitions.
    let typingActive = false;
    const setTyping = (active: boolean) => {
      if (typingActive === active) return;
      typingActive = active;
      try {
        onTyping?.(active);
      } catch (err) {
        log.warn("claude", "onTyping threw", {
          session: sessionKey,
          err: (err as Error).message,
        });
      }
    };
    let activity: ModelActivity | null = null;
    let hasStreamedText = false;
    let textBlockNeedsSeparator = false;
    const setActivity = (next: ModelActivity) => {
      if (activity === next) return;
      activity = next;
      try {
        onActivity?.(next);
      } catch (err) {
        log.warn("claude", "onActivity threw", {
          session: sessionKey,
          err: (err as Error).message,
        });
      }
    };
    proc.stdout.on("data", (chunk) => {
      armIdleTimer();
      try {
        onHeartbeat?.();
      } catch {
        // Never let a heartbeat listener break stream parsing.
      }
      stdout += chunk.toString();
      let nl = stdout.indexOf("\n");
      while (nl !== -1) {
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        nl = stdout.indexOf("\n");
        if (!line) continue;
        let evt: ClaudeEvent;
        try {
          evt = JSON.parse(line) as ClaudeEvent;
        } catch {
          continue;
        }
        if (evt.type === "stream_event") {
          const se = evt.event;
          if (se.type === "content_block_start" && se.content_block) {
            const cb = se.content_block;
            const isUserText =
              cb.type === "text" || (cb.type === "tool_use" && cb.name === "send_message");
            if (cb.type === "text") {
              textBlockNeedsSeparator = hasStreamedText;
            }
            setActivity(modelActivityForBlock(cb.type, cb.name));
            setTyping(isUserText);
          } else if (
            se.type === "content_block_delta" &&
            se.delta?.type === "text_delta" &&
            typeof se.delta.text === "string"
          ) {
            onTextDelta?.(textDeltaForBlock(se.delta.text, textBlockNeedsSeparator));
            textBlockNeedsSeparator = false;
            hasStreamedText = true;
          } else if (se.type === "content_block_stop" || se.type === "message_stop") {
            setTyping(false);
          }
          continue;
        }
        if (evt.type === "system" && evt.subtype === "compact_boundary") {
          const c = compactionFromEvent(evt);
          if (c) {
            compactions.push(c);
            maxCallContextTokens = contextAfterCompaction(c);
            firstCallContextTokens = 0;
            void logCompaction(sessionKey, c, cwd);
            try {
              onCompaction?.(c);
            } catch (err) {
              log.warn("claude", "onCompaction threw", {
                session: sessionKey,
                err: (err as Error).message,
              });
            }
          }
        } else if (evt.type === "system" && evt.subtype === "init") {
          sessionId = evt.session_id;
          log.debug("claude", "stream init", {
            session: sessionKey,
            sessionId,
            model: evt.model,
          });
        } else if (evt.type === "assistant") {
          if (evt.message.model) respModel = evt.message.model;
          // Per-call context tracking: each assistant event carries its
          // API call's own usage (repeated per content block — max()
          // makes repeats harmless). Skip subagent streams.
          if (!evt.parent_tool_use_id && evt.message.usage) {
            const size = iterationContextTokens(evt.message.usage);
            maxCallContextTokens = Math.max(maxCallContextTokens, size);
            firstCallContextTokens ||= size;
          }
          const blocks = evt.message.content;
          for (const block of blocks) {
            setActivity(
              modelActivityForBlock(
                block.type,
                block.type === "tool_use" && typeof block.name === "string"
                  ? block.name
                  : undefined,
              ),
            );
          }
          const text = blocks
            .filter((b): b is { type: "text"; text?: string } => b.type === "text")
            .map((b) => b.text ?? "")
            .join("")
            .trim();
          if (text) lastAssistantText = text;
          // Log tool_use events so audit trail shows what the model called
          // mid-turn (skills, send_message, start_job, schedule_reminder, etc.).
          for (const b of blocks) {
            if (b.type === "tool_use") {
              toolUseCount++;
              const tu = b as { name?: string; id?: string; input?: unknown };
              log.info("claude", "tool_use", {
                session: sessionKey,
                name: tu.name,
                id: tu.id,
                input_summary: summarizeToolInput(tu.input),
              });
              log.debug("claude", "tool_use input-full", {
                session: sessionKey,
                name: tu.name,
                input: tu.input,
              });
            }
          }
        } else if (evt.type === "user") {
          if (evt.isReplay && evt.uuid && evt.uuid === stamped.uuid) {
            echoed = true;
            continue;
          }
          // Tool results come back as role=user with tool_result blocks.
          for (const b of evt.message.content) {
            if (b.type === "tool_result") {
              setActivity("thinking");
              if (!DEBUG) continue;
              const tr = b as { tool_use_id?: string; is_error?: boolean; content?: unknown };
              log.debug("claude", "tool_result", {
                session: sessionKey,
                tool_use_id: tr.tool_use_id,
                is_error: tr.is_error,
                preview: snippet(summarizeToolResult(tr.content), 160),
              });
            }
          }
        } else if (evt.type === "result") {
          if (isUnsolicitedResult(evt, echoed)) {
            log.warn("claude", "skipped a result for a turn the CLI started itself", {
              session: sessionKey,
              num_turns: evt.num_turns,
            });
            continue;
          }
          // Turn ended — typing off regardless of whether a stream
          // content_block_stop already fired (defensive).
          setTyping(false);
          clearTimeout(timer);
          if (evt.is_error) {
            const detail = evt.result?.trim() || stderr.trim() || "claude returned error";
            log.error("claude", "result error", {
              session: sessionKey,
              dur: humanMs(Date.now() - started),
              ...formatModel(respModel),
              tools: toolUseCount,
              err: snippet(detail, 200),
            });
            finish({ ok: false, error: detail, claudeSessionId: sessionId || undefined });
          } else {
            // An empty reply isn't an error — the model may have done the
            // user's bidding entirely via tool calls (e.g. send_attachment)
            // and has nothing left to say. We send no text reply in that
            // case but still treat the run as a success so state persists.
            const reply = (evt.result ?? lastAssistantText).trim();
            const u = evt.usage;
            const cacheRead = u?.cache_read_input_tokens ?? 0;
            const cacheCreate = u?.cache_creation_input_tokens ?? 0;
            const inputTokens = u?.input_tokens ?? 0;
            const cacheable = cacheRead + cacheCreate + inputTokens;
            const hitPct = cacheable > 0 ? Math.round((cacheRead / cacheable) * 100) : 0;
            const ctxTokens =
              maxCallContextTokens > 0 || compactions.length > 0
                ? maxCallContextTokens
                : contextTokens(u);
            log.info("claude", "result ok", {
              session: sessionKey,
              dur: humanMs(Date.now() - started),
              ...formatModel(respModel),
              tools: toolUseCount,
              reply_chars: reply.length,
              in: inputTokens,
              out: u?.output_tokens ?? 0,
              cache_read: cacheRead,
              cache_create: cacheCreate,
              // Largest single API call — the auto-compact signal. The
              // cache_* fields sum every round-trip in the tool loop.
              ctx: humanCount(ctxTokens),
              cache_hit: `${hitPct}%`,
              ...(typeof evt.total_cost_usd === "number"
                ? { session_total_usd: evt.total_cost_usd.toFixed(4) }
                : {}),
            });
            finish({
              ok: true,
              reply,
              claudeSessionId: sessionId,
              usage: u,
              contextTokens: ctxTokens,
              firstCallContextTokens: firstCallContextTokens || undefined,
              compactions,
              totalCostUsd: evt.total_cost_usd,
              resumedProcess: args.includes("--resume"),
            });
          }
        }
      }
    });

    proc.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (!settled) {
        finish({
          ok: false,
          error:
            code === 0
              ? "claude exited without result event"
              : `claude exit ${code}: ${stderr.trim()}`,
        });
      }
    });

    proc.stdin.end(stamped.payload);
  });
}

function terminateProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // The process already exited.
    }
  }
}

/**
 * One-liner summary of a tool-use input — first ~3 fields with truncated
 * values. Full input is in the DEBUG line below. Keeps the info-level
 * log scannable even for tools with big string args.
 */
function summarizeToolInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") return String(input).slice(0, 80);
  const entries = Object.entries(input as Record<string, unknown>);
  const parts = entries.slice(0, 3).map(([k, v]) => {
    if (typeof v === "string") {
      const clean = v.replace(/\s+/g, " ").trim();
      const shown = clean.length > 60 ? `${clean.slice(0, 60)}…(len=${clean.length})` : clean;
      return `${k}=${shown}`;
    }
    if (Array.isArray(v)) return `${k}=[${v.length}]`;
    if (typeof v === "object" && v !== null) return `${k}={obj}`;
    return `${k}=${v}`;
  });
  return parts.join(" ") + (entries.length > 3 ? ` (+${entries.length - 3} more)` : "");
}

/**
 * Build the single stream-json line that carries a multimodal user turn.
 * The envelope text goes first so the model reads the framing before the
 * image(s). Content block order matters a little — some models pay more
 * attention to material earlier in the content array.
 */
function buildStreamJsonInput(envelope: string, images: InlineImage[]): string {
  const content: Array<Record<string, unknown>> = [{ type: "text", text: envelope }];
  for (const img of images) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.base64 },
    });
  }
  const msg = { type: "user", message: { role: "user", content } };
  return `${JSON.stringify(msg)}\n`;
}

function summarizeToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part)
          return String((part as { text?: string }).text ?? "");
        return JSON.stringify(part);
      })
      .join(" ");
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}
