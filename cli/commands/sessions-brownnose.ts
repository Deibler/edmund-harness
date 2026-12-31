/**
 * `edmund sessions brownnose …`
 *
 * Brown-nose is one aspect of a session (alongside reset/heal/wipe/etc.),
 * so it lives under `sessions` rather than as a separate top-level noun.
 * All subcommands follow the same `<verb> <key>` shape used there.
 */
import { existsSync } from "node:fs";
import type { loadConfig } from "../../src/config/config.ts";
import { CronStore } from "../../src/cron/store.ts";
import { resolveIntensity } from "../../src/ghost/intensity.ts";
import { contactFires } from "../../src/ghost/landed.ts";
import {
  type BrownNosePrefs,
  type FireRecord,
  GhostPrefsStore,
  enrollmentDefaults,
  snoozeActive,
} from "../../src/ghost/prefs.ts";
import { enqueueBrownNoseFire } from "../../src/ghost/queue.ts";
import { noteEnqueueFailed, readRecentDecisions, runGhostTick } from "../../src/ghost/think.ts";
import { ChatDb } from "../../src/imessage/db.ts";
import { getChatDisplayName, getGroupParticipants } from "../../src/imessage/participants.ts";
import { sandboxDir } from "../../src/persona/sandbox.ts";
import { AddressBook } from "../../src/sessions/address-book.ts";
import { ContactBook } from "../../src/sessions/contacts.ts";
import {
  type SessionKey,
  chatIdFromKey,
  isGroupSession,
  isSmsSession,
} from "../../src/sessions/key.ts";
import type { StateStore } from "../../src/sessions/store.ts";
import { SmsStore } from "../../src/sms/store.ts";
import { type Parsed, getString, hasFlag } from "../args.ts";
import { badge, color, fail, info, kv, ok, print, rel, section, table } from "../ui.ts";

const BN_USAGE =
  'usage: edmund sessions brownnose [list | show <key> | enable <key> | disable <key> [--reason …] | reset <key> | invoke <key> [--force|--fire-now|--dry-run|--brief "…"|--yes [--nudge "…"]]]';

export async function runBrownNose(
  p: Parsed,
  cfg: ReturnType<typeof loadConfig>,
  state: StateStore,
  contacts: ContactBook,
): Promise<void> {
  const sub = p.positional[1] ?? "list";
  const prefs = new GhostPrefsStore(cfg.paths.data_dir);
  const chatDb = new ChatDb(cfg.paths.chat_db);
  try {
    switch (sub) {
      case "list":
      case "ls":
        await bnList(state, prefs, contacts, chatDb);
        return;
      case "show":
        await bnShow(prefs, cfg, requireBnKey(p), state, contacts, chatDb);
        return;
      case "enable":
      case "on":
        await bnEnable(prefs, cfg, requireBnKey(p));
        return;
      case "disable":
      case "off":
        await bnDisable(prefs, cfg, requireBnKey(p), getString(p, "reason") ?? "operator CLI");
        return;
      case "reset":
        await bnReset(prefs, requireBnKey(p));
        return;
      case "invoke":
        await bnInvoke(cfg, prefs, chatDb, requireBnKey(p), {
          force: hasFlag(p, "force"),
          dryRun: hasFlag(p, "dry-run"),
          fireNow: hasFlag(p, "fire-now"),
          brief: getString(p, "brief"),
          yes: hasFlag(p, "yes"),
          nudge: getString(p, "nudge"),
        });
        return;
      default:
        fail(`unknown sessions brownnose subcommand: ${sub}`);
        info(BN_USAGE);
        process.exit(2);
    }
  } finally {
    prefs.close();
    chatDb.close();
  }
}

function requireBnKey(p: Parsed): SessionKey {
  // `edmund sessions brownnose <verb> <key>` — verb is positional[1], key is positional[2].
  const key = p.positional[2];
  if (!key) {
    fail("missing session key");
    info(BN_USAGE);
    process.exit(2);
  }
  return key as SessionKey;
}

/** Human label for a session: contact name for DMs; chat name (or member
 *  names) for groups — never a bare guid. */
function bnLabel(sessionKey: SessionKey, contacts: ContactBook, chatDb: ChatDb): string {
  const id = chatIdFromKey(sessionKey);
  if (!isGroupSession(sessionKey)) return contacts.displayName(id) ?? id;
  const chatName = getChatDisplayName(chatDb, id);
  if (chatName) return chatName;
  const members = bnMembers(sessionKey, contacts, chatDb);
  if (members.length > 0) {
    const shown = members.slice(0, 3).join(", ");
    return members.length > 3 ? `${shown} +${members.length - 3}` : shown;
  }
  return `group ${id.slice(0, 12)}…`;
}

function bnMembers(sessionKey: SessionKey, contacts: ContactBook, chatDb: ChatDb): string[] {
  if (!isGroupSession(sessionKey)) return [];
  try {
    return getGroupParticipants(chatDb, chatIdFromKey(sessionKey)).map(
      (h) => contacts.displayName(h) ?? h,
    );
  } catch {
    return [];
  }
}

async function bnList(
  state: StateStore,
  prefs: GhostPrefsStore,
  contacts: ContactBook,
  chatDb: ChatDb,
): Promise<void> {
  section("brown-nose state");
  const sessions = state.listSessions();
  if (sessions.length === 0) {
    info("no sessions yet.");
    return;
  }
  const now = Date.now();
  const prefsByKey = new Map(prefs.list().map((p) => [p.sessionKey, p]));
  const data = sessions.map((s) => {
    const key = s.sessionKey as SessionKey;
    const pref = prefsByKey.get(key);
    const kindBadge = isGroupSession(key) ? badge("group", "info") : badge("dm", "muted");
    const snoozed = pref && snoozeActive(pref, s.lastInboundMs ?? 0, now);
    const lastFire = pref ? prefs.recentFires(key, 1)[0] : undefined;
    return [
      bnLabel(key, contacts, chatDb),
      kindBadge,
      bnCell(pref) + (snoozed ? ` ${color.cyan("zzz")}` : ""),
      rel(s.lastInboundMs ?? 0),
      lastFire
        ? `${rel(lastFire.firedAtMs)} ${color.dim(`(${lastFire.outcome ?? "pending"})`)}`
        : color.dim("—"),
      color.dim(s.sessionKey),
    ];
  });
  table(["who", "kind", "brown_nose", "last msg", "last fire", "key"], data);
  print("");
  const enrolled = prefsByKey.size;
  const enabled = [...prefsByKey.values()].filter((p) => p.enabled).length;
  info(
    `${enabled} enabled · ${enrolled - enabled} disabled · ${sessions.length - enrolled} not enrolled · ${color.cyan("zzz")} = ghost-snoozed`,
  );
}

function bnCell(p: BrownNosePrefs | undefined): string {
  if (!p) return color.dim("(not enrolled)");
  if (!p.enabled) {
    const reason = p.disabledReason ? color.dim(`: ${p.disabledReason}`) : "";
    return `${color.yellow("off")}${reason}`;
  }
  return `${color.green("on")} ${color.dim(`(cap ${p.weeklyCap}/wk, ×${p.cooldownMultiplier.toFixed(1)})`)}`;
}

async function bnShow(
  prefs: GhostPrefsStore,
  cfg: ReturnType<typeof loadConfig>,
  sessionKey: SessionKey,
  state: StateStore,
  contacts: ContactBook,
  chatDb: ChatDb,
): Promise<void> {
  const label = bnLabel(sessionKey, contacts, chatDb);
  section(`brownnose · ${label}`);
  kv("key", color.dim(sessionKey));
  const members = bnMembers(sessionKey, contacts, chatDb);
  if (members.length > 0) kv("members", members.join(", "));
  const session = state.getSession(sessionKey);
  kv("last inbound", session?.lastInboundMs ? rel(session.lastInboundMs) : color.dim("never"));
  kv("last outbound", session?.lastOutboundMs ? rel(session.lastOutboundMs) : color.dim("never"));

  const row = prefs.get(sessionKey);
  if (!row) {
    info("no brown_nose_prefs row for this session (not enrolled).");
    return;
  }
  const params = resolveIntensity(cfg.brown_nose.intensity);
  kv("enabled", row.enabled ? color.green("true") : color.yellow("false"));
  if (!row.enabled && row.disabledReason) {
    kv("disabled reason", row.disabledReason);
    if (row.disabledAtMs) kv("disabled at", new Date(row.disabledAtMs).toISOString());
  }
  if (snoozeActive(row, session?.lastInboundMs ?? 0, Date.now())) {
    kv(
      "snoozed",
      `${color.cyan("yes")} until ${new Date(row.snoozeUntilMs ?? 0).toLocaleString()} ${color.dim("(any new inbound voids it)")}`,
    );
  }
  kv("timezone", row.timezone);
  kv("weekly cap", row.weeklyCap);
  kv("cooldown ×", row.cooldownMultiplier.toFixed(1));
  kv("active hours", bnFormatActiveHours(row.activeHours));
  kv(
    "intensity",
    `${color.bold(String(cfg.brown_nose.intensity))} → ${params.cooldownHours}h cd, ${params.weeklyCap}/wk, sweep ${params.sweepMin}-${params.sweepMax}m`,
  );

  if (row.focusSuggestions.length > 0) {
    print("");
    section("focus topics");
    for (const s of row.focusSuggestions) {
      print(`  ${color.cyan("•")} ${s.topic} ${color.dim(`(used ${s.usageCount}× this week)`)}`);
    }
  }

  // Decision-log stats: where do this chat's ticks actually go?
  const decisions = readRecentDecisions(sessionKey, 100) as Array<
    Record<string, unknown> & { act: boolean; tickAtMs: number }
  >;
  let acts = 0;
  let gateNos = 0;
  let modelNos = 0;
  let snoozes = 0;
  for (const d of decisions) {
    const reason = typeof d.reason === "string" ? d.reason : "";
    if (d.act) acts++;
    else if (d.gate || /^(cooldown|active_hours|enabled|weekly_cap|no prefs)/.test(reason))
      gateNos++;
    else modelNos++;
    if (typeof d.snoozeUntilMs === "number") snoozes++;
  }
  print("");
  section(`stats (last ${decisions.length} decisions)`);
  kv("acts", acts);
  kv("model NOs (paid)", modelNos);
  kv("gate NOs (free)", gateNos);
  kv("snoozes set", snoozes);

  // Ghost workspace: running notes + staged work.
  const wsDir = `${sandboxDir(sessionKey)}/brownnose`;
  const notesPath = `${wsDir}/current.md`;
  if (existsSync(notesPath)) {
    print("");
    section("ghost notes (current.md)");
    const notes = (await Bun.file(notesPath).text()).trim();
    for (const line of notes.split("\n").slice(0, 30)) print(`  ${line}`);
  }
  const staged: string[] = [];
  for (const sub of ["drafts", "research"]) {
    const dir = `${wsDir}/${sub}`;
    if (!existsSync(dir)) continue;
    for (const f of new Bun.Glob("*").scanSync({ cwd: dir })) staged.push(`${sub}/${f}`);
  }
  if (staged.length > 0) {
    print("");
    section(`staged work (${staged.length})`);
    for (const f of staged) print(`  ${color.cyan("•")} ${wsDir}/${f}`);
  }

  const recent = prefs.recentFires(sessionKey, 10);
  print("");
  section(`fires (${recent.length})`);
  if (recent.length === 0) {
    info("none yet.");
  } else {
    for (const f of recent) {
      print(
        `  ${color.dim(new Date(f.firedAtMs).toLocaleString())} ${bnOutcomeBadge(f.outcome)} ${color.dim(f.tags.join(", "))}`,
      );
      print(`    ${f.brief}`);
    }
  }

  print("");
  section(
    `ghost decisions (${Math.min(decisions.length, 25)} of ${decisions.length}, newest first)`,
  );
  if (decisions.length === 0) {
    info("none yet.");
    return;
  }
  for (const d of decisions.slice(0, 25)) {
    const when = color.dim(new Date(d.tickAtMs).toLocaleString());
    if (d.act) {
      const tags = Array.isArray(d.tags) ? (d.tags as string[]).join(", ") : "";
      print(`  ${when} ${badge("ACT", "ok")} ${color.dim(tags)}`);
      if (typeof d.brief === "string") print(`    ${d.brief}`);
      if (Array.isArray(d.contextFiles) && d.contextFiles.length > 0) {
        print(`    ${color.dim(`staged: ${(d.contextFiles as string[]).join(", ")}`)}`);
      }
    } else {
      const reason = typeof d.reason === "string" ? d.reason : "(no reason)";
      const isGate = Boolean(
        d.gate || /^(cooldown|active_hours|enabled|weekly_cap|no prefs)/.test(reason),
      );
      const tag = isGate ? badge("gate", "muted") : badge("NO", "warn");
      const snooze =
        typeof d.snoozeUntilMs === "number"
          ? ` ${color.cyan(`zzz→${new Date(d.snoozeUntilMs).toLocaleString()}`)}`
          : "";
      print(`  ${when} ${tag}${snooze}`);
      print(`    ${color.dim(reason)}`);
    }
  }
}

function bnOutcomeBadge(outcome: FireRecord["outcome"]): string {
  if (outcome === "engaged") return badge("engaged", "ok");
  if (outcome === "pushed_back") return badge("pushed_back", "fail");
  if (outcome === "ignored") return badge("ignored", "warn");
  if (outcome === "vetoed") return badge("vetoed", "muted");
  if (outcome === "error") return badge("error", "muted");
  return badge("pending", "muted");
}

function bnFormatActiveHours(hours: BrownNosePrefs["activeHours"]): string {
  if (hours.length === 0) return color.dim("(none — never fires)");
  return hours.map((w) => `${w.dow} ${w.start}-${w.end}`).join(", ");
}

async function bnEnable(
  prefs: GhostPrefsStore,
  cfg: ReturnType<typeof loadConfig>,
  sessionKey: SessionKey,
): Promise<void> {
  const existing = prefs.get(sessionKey);
  if (!existing) {
    prefs.upsert(sessionKey, {
      enabled: true,
      defaultsIfNew: bnDefaultsFromConfig(cfg, sessionKey),
    });
  } else {
    prefs.upsert(sessionKey, {
      enabled: true,
      disabledReason: null,
      disabledAtMs: null,
    });
  }
  ok(`enabled brown_nose for ${color.dim(sessionKey)}`);
}

async function bnDisable(
  prefs: GhostPrefsStore,
  cfg: ReturnType<typeof loadConfig>,
  sessionKey: SessionKey,
  reason: string,
): Promise<void> {
  const existing = prefs.get(sessionKey);
  const update = {
    enabled: false,
    disabledReason: reason,
    disabledAtMs: Date.now(),
  };
  if (!existing) {
    prefs.upsert(sessionKey, { ...update, defaultsIfNew: bnDefaultsFromConfig(cfg, sessionKey) });
  } else {
    prefs.upsert(sessionKey, update);
  }
  ok(`disabled brown_nose for ${color.dim(sessionKey)}`);
  info(`reason: ${color.dim(reason)}`);
}

async function bnReset(prefs: GhostPrefsStore, sessionKey: SessionKey): Promise<void> {
  prefs.remove(sessionKey);
  ok(`cleared brown_nose_prefs for ${color.dim(sessionKey)}`);
}

async function bnInvoke(
  cfg: ReturnType<typeof loadConfig>,
  prefs: GhostPrefsStore,
  chatDb: ChatDb,
  sessionKey: SessionKey,
  opts: {
    force: boolean;
    dryRun: boolean;
    fireNow: boolean;
    brief?: string;
    /** Force a yes: the ghost must act (see ForcedAsk in ghost/think.ts). */
    yes?: boolean;
    nudge?: string;
  },
): Promise<void> {
  section(`ghost tick · ${sessionKey}`);
  if (opts.nudge && !opts.yes) fail("--nudge goes with --yes (a forced brownnose)");
  const flags: string[] = [];
  if (opts.yes) flags.push(`forced yes${opts.nudge ? ` · nudge: ${opts.nudge}` : ""}`);
  if (opts.force) flags.push("force (bypass budgets)");
  if (opts.dryRun) flags.push("dry-run (no haiku)");
  if (opts.fireNow) flags.push("fire-now (no jitter)");
  if (opts.brief) flags.push(`brief override (skip ghost)`);
  if (flags.length > 0) info(flags.join(" · "));

  const contacts = new ContactBook(cfg.contacts, new AddressBook());
  // A text-message chat is read from the line's own store: chat.db holds
  // nothing for it, and the ghost was shown an empty conversation.
  const smsStore =
    cfg.sms.enabled && isSmsSession(sessionKey) ? new SmsStore(cfg.paths.data_dir) : null;
  const sms = smsStore
    ? { history: (id: string, limit: number) => smsStore.recentLines(id, limit) }
    : undefined;
  // Spacing counts from the last message that reached them, as it does for the
  // observer and the dashboard. Handed every fire, the queue held a chat two
  // days for a message the main model had vetoed.
  const spacing = {
    recentFires: (key: SessionKey, limit: number) =>
      contactFires(prefs, key, { chatDb, contacts, sms }, limit),
  };
  try {
    // --brief path: skip the ghost entirely and inject an operator-
    // supplied act:true decision. Used for manual "fire one now" testing
    // when the ghost is correctly declining and you want to exercise the
    // downstream fire path.
    if (opts.brief) {
      const decision = {
        act: true as const,
        tickAtMs: Date.now(),
        fireAtMs: opts.fireNow ? Date.now() + 500 : Date.now() + 30_000,
        brief: opts.brief,
        tags: ["operator-injected"],
        expiresAtMs: Date.now() + 60 * 60_000,
        confidence: "medium" as const,
      };
      ok("operator-injected decision: ACT");
      kv("fire at", new Date(decision.fireAtMs).toISOString());
      kv("brief", opts.brief);
      const crons = new CronStore(cfg.paths.data_dir);
      const res = enqueueBrownNoseFire({
        sessionKey,
        decision,
        config: cfg,
        crons,
        prefsStore: spacing,
        noJitter: opts.fireNow,
      });
      print("");
      if (res.enqueued) {
        ok(`enqueued cron ${color.cyan(res.jobId)}`);
        info(`fires at ${color.dim(new Date(res.jitteredFireAtMs).toISOString())}`);
      } else {
        fail(`enqueue declined: ${res.reason}`);
      }
      return;
    }

    // A forced one needs a prefs row to be forced on; an ordinary invoke
    // reports "not enrolled" as it always has.
    if (opts.yes && !prefs.get(sessionKey)) {
      prefs.upsert(sessionKey, { defaultsIfNew: bnDefaultsFromConfig(cfg, sessionKey) });
    }
    const decision = await runGhostTick(
      {
        sessionKey,
        bypassActiveHours: true,
        bypassBudgets: opts.force,
        dryRun: opts.dryRun,
        trigger: "operator",
        ...(opts.yes ? { forced: { nudge: opts.nudge, asap: opts.fireNow } } : {}),
      },
      { config: cfg, chatDb, contacts, prefs, ...(sms ? { sms } : {}) },
    );

    print("");
    if (decision.act) {
      ok("ghost decision: ACT");
      kv("fire at", new Date(decision.fireAtMs).toISOString());
      kv("expires at", new Date(decision.expiresAtMs).toISOString());
      kv("confidence", decision.confidence);
      kv("tags", decision.tags.join(", ") || color.dim("—"));
      print("");
      info("brief:");
      print(`  ${decision.brief}`);

      const crons = new CronStore(cfg.paths.data_dir);
      const enqDecision = opts.fireNow ? { ...decision, fireAtMs: Date.now() + 500 } : decision;
      const res = enqueueBrownNoseFire({
        sessionKey,
        decision: enqDecision,
        config: cfg,
        crons,
        sessionPrefs: prefs.get(sessionKey),
        prefsStore: spacing,
        noJitter: opts.fireNow,
      });
      print("");
      if (res.enqueued) {
        ok(`enqueued cron ${color.cyan(res.jobId)}`);
        info(`fires at ${color.dim(new Date(res.jitteredFireAtMs).toISOString())}`);
        if (res.replaced?.length) info(`took the place of ${res.replaced.join(", ")}`);
      } else {
        noteEnqueueFailed(sessionKey, res.reason);
        fail(`enqueue declined: ${res.reason}`);
      }
    } else {
      info(`ghost decision: ${color.yellow("NO")}`);
      print(`  reason: ${color.dim(decision.reason)}`);
    }
  } finally {
    smsStore?.close();
  }
}

function bnDefaultsFromConfig(cfg: ReturnType<typeof loadConfig>, sessionKey: SessionKey) {
  // The shared defaults. This carried its own copy, still the legacy hours:
  // weekdays 9 to 7 for a DM and none at all for a group, so a group first
  // enabled from the CLI could never fire.
  return enrollmentDefaults(cfg.brown_nose, sessionKey);
}
