/**
 * `edmund sessions list`             — every session, newest first.
 * `edmund sessions reset    <key>`   — clear the provider thread id (force cold start).
 * `edmund sessions compact  <key>`   — compact a Claude session JSONL down to TARGET_AFTER_COMPACT.
 * `edmund sessions heal     <key>`   — run the healer registered for the last recorded error class.
 * `edmund sessions invoke   <key>`   — heal + run the recovery-context turn (model decides what to say).
 * `edmund sessions rerun    <key>`   — invoke against the most recent unanswered inbound (ignores cooldown).
 * `edmund sessions wipe     <key>`   — delete the session row, replayed-rowId entries, and the JSONL file.
 *
 * For invoke/rerun, the model talks to the user — use sparingly.
 */

import { existsSync, unlinkSync } from "node:fs";
import { wakeThread } from "../../src/channels/history.ts";
import { HEALERS } from "../../src/claude/healers.ts";
import {
  TARGET_AFTER_COMPACT,
  compactSession,
  sessionFilePath,
} from "../../src/claude/session-compact.ts";
import { loadConfig } from "../../src/config/config.ts";
import { ChatDb } from "../../src/imessage/db.ts";
import { type FailureClass, classifyError } from "../../src/model/failure-class.ts";
import { ensureSandbox } from "../../src/persona/sandbox.ts";
import { loadUnansweredInbound, runRecoveryTurn } from "../../src/recovery/turn.ts";
import { AddressBook } from "../../src/sessions/address-book.ts";
import { ContactBook } from "../../src/sessions/contacts.ts";
import { EchoCache } from "../../src/sessions/echo-cache.ts";
import { chatIdFromKey, isGroupSession } from "../../src/sessions/key.ts";
import { SessionLocks } from "../../src/sessions/locks.ts";
import { type SessionRecord, StateStore } from "../../src/sessions/store.ts";
import type { Parsed } from "../args.ts";
import { badge, color, fail, info, ok, print, rel, section, table } from "../ui.ts";
import { runBrownNose } from "./sessions-brownnose.ts";

const USAGE = [
  "usage: edmund sessions <subcommand>",
  "",
  "  list                                          — every session, newest first",
  "  reset <key>                                   — clear provider thread id (force cold)",
  "  compact <key>                                 — compact Claude session JSONL",
  "  heal <key>                                    — run healer for last error class",
  "  invoke <key>                                  — heal + recovery-context turn",
  "  rerun <key>                                   — invoke ignoring cooldown",
  "  wipe <key>                                    — drop session row + JSONL",
  "  pending                                       — show orphaned inbound ack rows",
  "",
  "  brownnose list                                — every session's brown-nose state",
  "  brownnose show <key>                          — full snapshot",
  "  brownnose enable <key>                        — turn brown-nose on",
  "  brownnose disable <key> [--reason …]          — turn off + record reason",
  "  brownnose reset <key>                         — drop brown-nose prefs row",
  "  brownnose invoke <key> [--force|--fire-now|--dry-run]   — ask the ghost now (it may say no)",
  '  brownnose invoke <key> --yes [--nudge "…"] [--fire-now] — force one: it will act',
  "                                                — manual ghost tick",
].join("\n");

export async function sessionsCommand(p: Parsed): Promise<void> {
  const sub = p.positional[0] ?? "list";
  const cfg = loadConfig();
  const state = new StateStore(cfg.paths.data_dir);
  const contacts = new ContactBook(cfg.contacts, new AddressBook());
  try {
    switch (sub) {
      case "list":
      case "ls":
        await listSessions(state, contacts);
        return;
      case "reset":
        await resetSession(state, requireKey(p));
        return;
      case "compact":
        await compactSubcmd(state, requireKey(p));
        return;
      case "heal":
        await healSubcmd(state, requireKey(p));
        return;
      case "invoke":
        await invokeSubcmd(cfg, state, contacts, requireKey(p), { forceIgnoreCooldown: false });
        return;
      case "rerun":
        await invokeSubcmd(cfg, state, contacts, requireKey(p), { forceIgnoreCooldown: true });
        return;
      case "wipe":
        await wipeSubcmd(state, requireKey(p));
        return;
      case "pending":
        await showPending(state, contacts);
        return;
      case "brownnose":
      case "bn":
        await runBrownNose(p, cfg, state, contacts);
        return;
      default:
        fail(`unknown sessions subcommand: ${sub}`);
        info(USAGE);
        process.exit(2);
    }
  } finally {
    state.close();
  }
}

function requireKey(p: Parsed): string {
  const key = p.positional[1];
  if (!key) {
    fail("missing session key");
    info(USAGE);
    process.exit(2);
  }
  return key;
}

async function listSessions(state: StateStore, contacts: ContactBook): Promise<void> {
  const rows = state.listSessions();
  section("sessions");
  if (rows.length === 0) {
    info("none yet.");
    return;
  }
  const data = rows.map((s) => {
    const id = chatIdFromKey(s.sessionKey);
    const label = isGroupSession(s.sessionKey)
      ? `group ${id.slice(0, 12)}…`
      : (contacts.displayName(id) ?? id);
    const errCell = s.lastErrorClass
      ? color.red(`${s.lastErrorClass}×${s.healAttemptsCount}`)
      : color.dim("—");
    return [
      label,
      isGroupSession(s.sessionKey) ? badge("group", "info") : badge("dm", "muted"),
      rel(s.lastInboundMs),
      rel(s.lastOutboundMs),
      s.claudeSessionId
        ? color.dim(`${s.sessionBackend ?? "claude"}:${s.claudeSessionId.slice(0, 8)}`)
        : color.red(`(${s.sessionBackend ?? "unbound"}:cold)`),
      errCell,
      color.dim(s.sessionKey),
    ];
  });
  table(["who", "kind", "last in", "last out", "provider:thread", "last err", "key"], data);
  print("");
  info(`${rows.length} session(s)`);
}

async function resetSession(state: StateStore, key: string): Promise<void> {
  if (!state.getSession(key)) {
    fail("no such session");
    process.exit(1);
  }
  state.forgetThreads(key);
  ok(`cleared provider thread for ${key} — next turn will cold-start.`);
}

async function compactSubcmd(state: StateStore, key: string): Promise<void> {
  const sess = state.getSession(key);
  if (!sess) {
    fail("no such session");
    process.exit(1);
  }
  if (!sess.claudeSessionId) {
    fail("session has no provider thread id (never ran or already reset)");
    process.exit(1);
  }
  if (sess.sessionBackend === "codex") {
    info("Codex owns compaction for this thread; the manual JSONL compactor is Claude-only.");
    return;
  }
  const sandboxPath = ensureSandbox(key, null);
  const path = sessionFilePath(sandboxPath, sess.claudeSessionId);
  if (!existsSync(path)) {
    fail(`session file not found at ${path}`);
    process.exit(1);
  }
  const result = compactSession(path, TARGET_AFTER_COMPACT);
  if (!result.changed) {
    info(
      `no compaction needed (${(result.beforeBytes / 1_000_000).toFixed(2)} MB, target ${(TARGET_AFTER_COMPACT / 1_000_000).toFixed(0)} MB).`,
    );
    return;
  }
  ok(
    `compacted: ${(result.beforeBytes / 1_000_000).toFixed(2)} MB → ${(result.afterBytes / 1_000_000).toFixed(2)} MB (${result.imagesCompacted}/${result.totalImages} images elided)`,
  );
}

async function healSubcmd(state: StateStore, key: string): Promise<void> {
  const sess = state.getSession(key);
  if (!sess) {
    fail("no such session");
    process.exit(1);
  }
  const cls = (sess.lastErrorClass ?? "unknown") as FailureClass;
  const healer = healerForSession(sess, cls);
  if (!healer) {
    info(`no healer registered for class "${cls}". Nothing to heal.`);
    return;
  }
  const sandboxPath = ensureSandbox(key, null);
  const result = await healer(key, { state, sandboxPath });
  if (!result.ok) {
    fail(`heal failed: ${result.detail ?? "(no detail)"}`);
    process.exit(1);
  }
  if (!result.changed) {
    info(`heal ran (class=${cls}) but didn't need to change anything. ${result.detail ?? ""}`);
    return;
  }
  ok(`healed (class=${cls}): ${result.detail ?? ""}`);
}

async function invokeSubcmd(
  cfg: ReturnType<typeof loadConfig>,
  state: StateStore,
  contacts: ContactBook,
  key: string,
  opts: { forceIgnoreCooldown: boolean },
): Promise<void> {
  const sess = state.getSession(key);
  if (!sess) {
    fail("no such session");
    process.exit(1);
  }
  if (!opts.forceIgnoreCooldown && sess.lastRecoveryAttemptMs > 0) {
    const cooldown = cfg.recovery.cooldown_minutes * 60_000;
    const since = Date.now() - sess.lastRecoveryAttemptMs;
    if (since < cooldown) {
      const remaining = Math.round((cooldown - since) / 1000);
      fail(`recovery cooldown active (${remaining}s remaining). Use \`rerun\` to force.`);
      process.exit(1);
    }
  }
  const chatDb = new ChatDb(cfg.paths.chat_db);
  const echoes = new EchoCache();
  const locks = new SessionLocks();
  try {
    const cls = (sess.lastErrorClass ?? "unknown") as FailureClass;
    const healer = healerForSession(sess, cls);
    let healed = false;
    if (healer) {
      const sandboxPath = ensureSandbox(key, null);
      const r = await healer(key, { state, sandboxPath });
      healed = r.changed;
      if (!r.ok) {
        fail(`heal failed before invoke: ${r.detail ?? "(no detail)"}`);
        process.exit(1);
      }
      if (r.changed) info(`pre-invoke heal (class=${cls}): ${r.detail ?? ""}`);
    }
    const unanswered = loadUnansweredInbound(chatDb, sess.chatGuid, sess.lastOutboundMs);
    if (unanswered.length === 0) {
      info("no unanswered inbound for this session — nothing to invoke against.");
      return;
    }
    info(`invoking on ${unanswered.length} unanswered message(s)…`);
    const result = await runRecoveryTurn(
      key,
      {
        errorClass: cls,
        healed,
        rawError: null,
        unanswered,
        nowMs: Date.now(),
      },
      {
        config: cfg,
        state,
        chatDb,
        echoes,
        locks,
        recentThread: (k, guid) => wakeThread(k, guid, { config: cfg, chatDb, contacts }),
      },
    );
    if (!result.ok) {
      fail(`invoke failed: ${classifyError(result.error)} — ${result.error}`);
      process.exit(1);
    }
    if (result.silenced) {
      ok("model produced a silence-intent reply (no message sent).");
    } else {
      ok(`reply delivered (${result.sent} chunk(s)).`);
    }
  } finally {
    chatDb.close();
  }
}

async function wipeSubcmd(state: StateStore, key: string): Promise<void> {
  const sess = state.getSession(key);
  if (!sess) {
    fail("no such session");
    process.exit(1);
  }
  // Delete the on-disk JSONL too (Claude Code's transcript). The session
  // record is the daemon's pointer; without it the file is orphaned.
  if (sess.claudeSessionId && sess.sessionBackend !== "codex") {
    const sandboxPath = ensureSandbox(key, null);
    const path = sessionFilePath(sandboxPath, sess.claudeSessionId);
    if (existsSync(path)) {
      try {
        unlinkSync(path);
        info(`removed ${path}`);
      } catch (err) {
        fail(`could not delete session jsonl: ${(err as Error).message}`);
        // proceed anyway — the state row is what matters for routing
      }
    }
  }
  state.deleteSession(key);
  ok(`wiped session ${key}`);
}

function healerForSession(session: SessionRecord, cls: FailureClass) {
  if (
    session.sessionBackend === "codex" &&
    (cls === "request_too_large" || cls === "image_dim_exceeded" || cls === "bad_tool_ids")
  ) {
    return null;
  }
  return HEALERS[cls];
}

async function showPending(state: StateStore, contacts: ContactBook): Promise<void> {
  const acks = state.listInboundAcks();
  section("orphaned inbound acks");
  if (acks.length === 0) {
    info("none — all acks have been cleared.");
    return;
  }
  info(
    `\n${color.bold(String(acks.length))} orphaned row(s) — survived a crash or haven't yet been answered:\n`,
  );
  for (const a of acks) {
    const id = chatIdFromKey(a.sessionKey);
    const label = isGroupSession(a.sessionKey)
      ? `group ${id.slice(0, 12)}…`
      : (contacts.displayName(id) ?? id);
    const age = Math.round((Date.now() - a.createdMs) / 1000);
    const ageStr =
      age < 60 ? `${age}s` : age < 3600 ? `${Math.round(age / 60)}m` : `${Math.round(age / 3600)}h`;
    info(`  rowId=${a.rowId}  session=${label}  age=${ageStr}`);
  }
  info(
    `\nThese will be replayed through the catch-up coalescer on the next boot.\nUse ${color.cyan("edmund sessions reset <key>")} to force a cold-start if they're stuck.`,
  );
}
