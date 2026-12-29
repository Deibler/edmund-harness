/**
 * Shared API types. Imported by both server routes and web hooks so the
 * request/response shape is a single source of truth.
 */

export type AuthStatus = { authenticated: boolean; pinConfigured: boolean };

// ── generation credits (routes/credits.ts) ──────────────────────────

/** One row of the Credits page: a known conversation (or an added person)
 *  with what it pays with right now, live numbers from OpenRouter and Stripe
 *  when they could be read, and what the paywall has done to it. */
export type WalletDto = {
  sessionKey: string;
  handle: string;
  label: string;
  kind: "dm" | "group";
  /** The operator's own DM — house by default, wallet only by explicit flip. */
  isOperator: boolean;
  /** What the NEXT generation will bill to, via the shared resolver. */
  paysWith: "wallet" | "house-operator" | "house-override" | "house-group";
  billingMode: "wallet" | "house";
  hasKey: boolean;
  keyHash: string | null;
  disabled: boolean;
  createdAtMs: number | null;
  /** Last inbound message on this conversation (null = no session yet). */
  lastInboundMs: number | null;
  /** True when the numbers below were read from OpenRouter on this request. */
  live: boolean;
  remainingUsd: number | null;
  usageUsd: number | null;
  limitUsd: number | null;
  /** From Stripe on this request; null when unreadable or not a wallet. */
  paidTotalUsd: number | null;
  creditedTotalUsd: number | null;
  /** limit − (starter + Stripe credit): a gift from the operator when positive. */
  operatorAdjustUsd: number | null;
  payments: PaymentDto[];
  paywallHits: number;
  lastPaywallAtMs: number | null;
  lastPaywallGeneration: "image" | "video" | "audio" | null;
  /** When the live read failed, when the fallback snapshot was taken. */
  lastSeenAtMs: number | null;
};

/** One Stripe payment, read live from Stripe. */
export type PaymentDto = {
  paymentIntent: string;
  checkoutSession: string | null;
  createdMs: number;
  paidUsd: number;
  creditedUsd: number;
  receiptUrl: string | null;
  invoicePdfUrl: string | null;
};

export type CreditEventDto = {
  id: number;
  sessionKey: string;
  handle: string;
  label: string;
  kind:
    | "refused-exhausted"
    | "refused-short"
    | "refused-unavailable"
    | "refused-disabled"
    | "refused-account";
  generation: "image" | "video" | "audio";
  atMs: number;
  remainingUsd: number | null;
  costUsd: number | null;
  detail: string | null;
};

export type CreditsOverviewDto = {
  enabled: boolean;
  provisioningConfigured: boolean;
  stripeConfigured: boolean;
  webhookConfigured: boolean;
  operatorHandle: string;
  settings: {
    starterUsd: number;
    lowWatermarkUsd: number;
    creditRatio: number;
    minTopupUsd: number;
    maxTopupUsd: number;
    presetsUsd: number[];
  };
  wallets: WalletDto[];
  /** Newest paywall hits across everyone. */
  paywall: CreditEventDto[];
  /** How long the live OpenRouter + Stripe reads took for this response. */
  liveMs: number;
};

export type LiabilityDto = {
  accountRemainingUsd: number | null;
  outstandingUsd: number;
  wallets: number;
  walletsRead: number;
  short: boolean;
  checkedAtMs: number;
};

export type SessionSummary = {
  sessionKey: string;
  label: string;
  isGroup: boolean;
  /** The line the conversation is on: iMessage, the text-message line, or neither (mirror, agents). */
  channel: "imessage" | "sms" | "other";
  chatGuid: string | null;
  claudeSessionId: string | null;
  lastInboundMs: number;
  lastOutboundMs: number;
  createdAt: number;
  activeCrons: number;
  activeAgents: number;
};

export type CronJobDto = {
  id: string;
  sessionKey: string;
  sessionLabel: string;
  systemEvent: string;
  schedule: unknown;
  scheduleSummary: string;
  kind: "scheduled" | "poke" | "retry" | "agent-done" | "team-done";
  nextFireMs: number;
  createdAt: number;
  lastFiredMs: number | null;
  status: "active" | "paused" | "canceled" | "done";
};

export type AgentDto = {
  id: string;
  parentSessionKey: string;
  parentSessionLabel: string;
  task: string;
  taskPreview: string;
  status: "pending" | "running" | "done" | "failed" | "canceled";
  /** In line for a place to run (src/agents/capacity.ts). */
  waiting: boolean;
  pid: number | null;
  spawnedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  teamId: string | null;
  role: string | null;
  deliveredAt: number | null;
  sandboxPath: string;
  resultPath: string;
  logPath: string;
};

export type LogLine = {
  ts: number;
  level: "debug" | "info" | "warn" | "error" | "plain";
  tag: string | null;
  text: string;
  /** Monotonic ID so the client can dedupe / key a virtualized list. */
  seq: number;
};

export type MediaItem = {
  sessionKey: string | null;
  sessionLabel: string;
  kind: "image" | "video" | "audio" | "other";
  direction: "generated" | "received";
  path: string;
  relativeUrl: string;
  sizeBytes: number;
  mtimeMs: number;
};

export type ChatLine = {
  rowId: number;
  timestampMs: number;
  fromHandle: string;
  fromLabel: string;
  fromMe: boolean;
  text: string;
};

export type DaemonStatus = {
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExitCode: number | null;
  debug: "on" | "off" | "unset";
  raw: string;
};

export type ActivityEvent =
  | { kind: "inbound"; ts: number; sessionKey: string; sessionLabel: string; preview: string }
  | { kind: "outbound"; ts: number; sessionKey: string; sessionLabel: string; preview: string }
  | {
      kind: "agent";
      ts: number;
      sessionKey: string;
      sessionLabel: string;
      agentId: string;
      status: AgentDto["status"];
      taskPreview: string;
    }
  | {
      kind: "cron";
      ts: number;
      sessionKey: string;
      sessionLabel: string;
      jobId: string;
      summary: string;
    }
  | { kind: "error"; ts: number; tag: string | null; text: string };

/** @public Imported by the operator dashboard (dashboard/web), which knip does not analyse. */
export type BgJobDto = {
  id: string;
  sessionKey: string;
  label: string;
  sandboxPath: string;
  toolName: string;
  argsJson: string;
  status: "pending" | "running" | "done" | "failed";
  pid: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  resultPath: string | null;
  resultSummary: string | null;
  errorText: string | null;
  wakeFiredAt: number | null;
};

export type SkillDto = {
  name: string;
  source: string;
  version: string | null;
  sha: string | null;
  installedAt: number;
  needsApproval: boolean;
  approvedAt: number | null;
  hasScripts: boolean;
  disabled: boolean;
};

export type RecallCoverage = {
  indexedMsgs: number;
  totalInWindow: number;
  pendingMsgs: number;
  indexedArtifacts: number;
  totalArtifacts: number;
  indexedPeople: number;
  totalPeople: number;
  dbBytes: number;
  lastIndexedAtMs: number | null;
  reindexing: boolean;
};

export type AlertDto = {
  id: number;
  category: string;
  signature: string;
  text: string;
  context: string | null;
  firedAtMs: number;
  delivered: boolean;
};

export type AlertMuteDto = {
  category: string;
  untilMs: number;
};

export type RecoveryRowDto = {
  sessionKey: string;
  label: string;
  lastInboundMs: number | null;
  lastOutboundMs: number | null;
  stuckSeconds: number;
  healFailures: number;
  lastErrorText: string | null;
  cooldownUntilMs: number | null;
};

export type PoolStatsDto = {
  enabled: boolean;
  maxWorkers: number;
  poolSize: number;
  hits: number;
  misses: number;
  rebinds: number;
  deadDiscards: number;
  idleEvictions: number;
  lruEvictions: number;
  windowStartMs: number;
};

export type ContactDto = {
  name?: string;
  handles: string[];
  notes?: string;
};

export type OverviewSnapshot = {
  daemon: DaemonStatus;
  sessions: { total: number; dms: number; groups: number };
  agents: { active: number; waiting: number; stuck: number; last24h: number };
  crons: { active: number; nextDueMs: number | null };
  errorsLastHour: number;
  recent: ActivityEvent[];
};

// ── The text-message line as conversations (routes/sms.ts) ────────────────

export type SmsPerson = {
  handle: string;
  /** A saved or learned name, else the number written for reading. */
  name: string;
  /** False when `name` is only the number. */
  named: boolean;
};

export type SmsThread = {
  /** The handle for a one-to-one conversation, the Conversation SID for a group. */
  id: string;
  kind: "dm" | "group";
  title: string;
  /** Everyone in it but the assistant. */
  participants: SmsPerson[];
  lastAtMs: number;
  preview: string;
  lastFromMe: boolean;
  count: number;
};

export type SmsHeldSender = {
  person: SmsPerson;
  texts: { atMs: number; text: string; attachment: boolean }[];
};

export type SmsThreadsResponse = {
  /** False when [sms] is off: there is no line to show. */
  enabled: boolean;
  line: { number: string; name: string; canSend: boolean };
  threads: SmsThread[];
  held: SmsHeldSender[];
};

export type SmsThreadMessage = {
  id: number;
  atMs: number;
  /** Sent by the assistant (or typed on this page). */
  fromMe: boolean;
  from: SmsPerson | null;
  text: string;
  /** Files that came with it; listed by GET /api/sms/media/:id. */
  attachments: number;
};

export type SmsMediaItem = {
  index: number;
  contentType: string;
  /** "photo", "video", "voice memo", "contact card" or "file". */
  kind: string;
  filename: string | null;
};

/**
 * Someone the assistant talks to who has no saved name: not in [[contacts]],
 * not in the address book. The Contacts page lists them so they can be named.
 */
export type UnsavedPersonDto = {
  handle: string;
  /** A name the assistant was told in conversation, when it was told one. */
  learnedName: string | null;
  /** The lines they have been seen on. */
  lines: ("imessage" | "sms")[];
  /** Where: "DM", or the group texts they are in. */
  seenIn: string[];
  lastSeenMs: number | null;
};

// ── brown nose (routes/brownnose.ts) ────────────────────────────────

/** How a delivered proactive message was received (src/ghost/prefs.ts). */
type BnOutcome = "engaged" | "reacted" | "ignored" | "pushed_back" | "vetoed" | "error";

/** What became of a fire: the message went out, the main model stayed
 *  quiet, the run or the send failed, it is being written right now, or it
 *  was cut off before it finished. */
export type BnFireResult = "sent" | "kept_quiet" | "failed" | "writing" | "interrupted";

export type BnStatusCode =
  | "global_off"
  | "not_enrolled"
  | "off"
  | "no_hours"
  | "queued"
  | "waiting_reply"
  | "snoozed"
  | "resting"
  | "weekly_cap"
  | "outside_hours"
  | "ready";

/** The one thing most in the way of the ghost messaging a chat on its own. */
export type BnStatus = {
  code: BnStatusCode;
  /** A few words for a table cell. */
  label: string;
  /** One or two sentences on what that means. */
  detail: string;
  /** When this ends, where that is known. */
  untilMs: number | null;
};

export type BnHours = Array<{ dow: string; start: string; end: string }>;

export type BnQueuedDto = {
  jobId: string;
  sessionKey: string;
  label: string;
  nextFireMs: number;
  createdAt: number;
  brief: string;
  tags: string[];
  expiresAtMs: number | null;
  confidence: "low" | "medium" | "high" | null;
  /** The operator asked for this one: it is sent whatever pacing says. */
  forced: boolean;
  nudge: string | null;
};

export type BnFireDto = {
  id: number;
  sessionKey: string;
  label: string;
  firedAtMs: number;
  brief: string;
  tags: string[];
  result: BnFireResult;
  outcome: BnOutcome | null;
  reactionGlyph: string | null;
  forced: boolean;
  nudge: string | null;
  /** What the chat itself shows of it: what Edmund wrote first after the
   *  fire. Null when the chat was not looked at for this row. */
  sent: Array<{ atMs: number; text: string }> | null;
};

/** A line of a chat's decision log: the ghost chose to act, said no, the
 *  cheap first pass said no, a pacing rule held it before any model ran, the
 *  run failed, or the harness noted that a decision did not become a message. */
export type BnDecisionKind = "act" | "ghost_no" | "prescreen_no" | "rule" | "error" | "note";

export type BnDecisionDto = {
  tickAtMs: number;
  kind: BnDecisionKind;
  reason: string | null;
  brief: string | null;
  tags: string[];
  fireAtMs: number | null;
  expiresAtMs: number | null;
  confidence: string | null;
  contextFiles: string[];
  snoozeUntilMs: number | null;
  /** What woke the look: settled, sweep, quiet_4h, quiet_24h, window_start, operator. */
  trigger: string | null;
  forced: boolean;
  nudge: string | null;
  /** A forced look whose ghost wrote no brief: what it said instead. */
  ghostLeftNoBrief: string | null;
  elapsedMs: number | null;
  costUsd: number | null;
  model: string | null;
};

/** Where a run the operator started stands. Everything from `queued` on is
 *  read from the queue and the fire record, not remembered by the page. */
export type BnRunStage =
  | "thinking"
  | "blocked"
  | "said_no"
  | "failed"
  | "queue_failed"
  | "queued"
  | "writing"
  | "sent"
  | "kept_quiet"
  | "send_failed"
  | "not_sent"
  | "cancelled";

export type BnRunDto = {
  id: string;
  sessionKey: string;
  label: string;
  /** force: it will act. ask: the ghost decides, as on any look. */
  mode: "force" | "ask";
  nudge: string | null;
  /** now: sent as soon as the brief is ready. ghost: at the moment the ghost picks. */
  when: "now" | "ghost";
  startedAtMs: number;
  /** When the ghost's part ended. */
  decidedAtMs: number | null;
  stage: BnRunStage;
  /** True while something is still going to happen without the operator. */
  live: boolean;
  /** One sentence on where it stands. */
  headline: string;
  /** The reason, where the headline needs one. */
  detail: string | null;
  decision: BnDecisionDto | null;
  jobId: string | null;
  fireAtMs: number | null;
  fire: BnFireDto | null;
  /** How many queued messages this one took the place of. */
  replaced: number;
};

/** One thing a forced brownnose runs into on a chat, said before it is asked for. */
export type BnCheck = {
  rule: string;
  /** blocks: it cannot be forced until this changes. waits: it goes out
   *  later. overridden: a pacing rule this ask skips. replaces: it takes the
   *  place of what is queued. */
  effect: "blocks" | "waits" | "overridden" | "replaces";
  text: string;
};

/** The last 7 days, every chat. */
export type BnWeek = {
  /** Times a model looked at a chat. */
  looks: number;
  screenedOut: number;
  ghostNo: number;
  /** Held by a pacing rule before any model ran (not counted in looks). */
  ruleHeld: number;
  errors: number;
  decidedToAct: number;
  /** Of decidedToAct: asked for by the operator. */
  forced: number;
  /** Decisions to act that were never sent (could not be queued, or dropped at send time). */
  notSent: number;
  sent: number;
  keptQuiet: number;
  failed: number;
  replied: number;
  reacted: number;
  ignored: number;
  pushedBack: number;
  awaiting: number;
};

export type BnRowDto = {
  sessionKey: string;
  label: string;
  isGroup: boolean;
  channel: "imessage" | "sms" | "other";
  members: string[];
  lastInboundMs: number | null;
  enrolled: boolean;
  enabled: boolean;
  status: BnStatus;
  weeklyUsed: number;
  weeklyCap: number | null;
  activeHours: BnHours;
  lastFire: {
    firedAtMs: number;
    result: BnFireResult;
    outcome: BnOutcome | null;
    reactionGlyph: string | null;
    forced: boolean;
  } | null;
  /** The ghost's last look at this chat (notes left out). */
  lastLook: { tickAtMs: number; kind: BnDecisionKind; reason: string | null } | null;
  /** A run the operator started that is still going. */
  running: boolean;
};

export type BnGlobals = {
  enabled: boolean;
  intensity: number;
  cooldownHours: number;
  weeklyCap: number;
  sweepMin: number;
  sweepMax: number;
  maxTicksPerDay: number;
  prescreen: boolean;
  ghostModel: string;
};

export type BnOverview = {
  globals: BnGlobals;
  week: BnWeek;
  counts: { chats: number; enrolled: number; on: number };
  runs: BnRunDto[];
  queued: BnQueuedDto[];
  recentFires: BnFireDto[];
  sessions: BnRowDto[];
};

export type BnDetail = {
  sessionKey: string;
  label: string;
  isGroup: boolean;
  channel: "imessage" | "sms" | "other";
  handle: string;
  members: string[];
  lastInboundMs: number | null;
  lastOutboundMs: number | null;
  prefs: {
    enabled: boolean;
    disabledReason: string | null;
    disabledAtMs: number | null;
    weeklyCap: number;
    cooldownMultiplier: number;
    timezone: string;
    activeHours: BnHours;
    focusSuggestions: Array<{ topic: string; usageCount: number; expiresAtMs: number | null }>;
    snoozeUntilMs: number | null;
    snoozeActive: boolean;
    /** What the person wrote on their own settings page. */
    userNote: string | null;
  } | null;
  status: BnStatus;
  /** What forcing would run into right now (services/brownnose.ts forceChecks). */
  checks: BnCheck[];
  weeklyUsed: number;
  weeklyCap: number | null;
  /** Counts over the decisions returned below. */
  stats: {
    looks: number;
    acts: number;
    ghostNos: number;
    screenedOut: number;
    ruleHeld: number;
    errors: number;
  };
  runs: BnRunDto[];
  queued: BnQueuedDto[];
  fires: BnFireDto[];
  decisions: BnDecisionDto[];
  workspace: {
    currentNotes: string | null;
    files: Array<{ path: string; rel: string; sizeBytes: number; modifiedAtMs: number }>;
  };
};

type WrappedTheme = "sky" | "grooves" | "paper";
export type WrappedRow = {
  id: string;
  label: string;
  group: boolean;
  channel: "iMessage" | "SMS";
  days: number;
  yearDays: number;
  months: number;
  otherReason?: string;
  proactive: boolean;
  snoozeUntilMs?: number | null;
  withdrawn?: boolean;
  deliveredMs: number | null;
  state:
    | "available"
    | "insufficient"
    | "building"
    | "review"
    | "failed"
    | "waiting"
    | "delivered"
    | "publishing";
  detail: string;
  progress?: { current: number; total: number; phase: string; director: string };
  resumable?: boolean;
  reused?: number;
  review?: {
    failure?: string;
    invitation: string;
    card: { title: string; description: string; alt: string };
    versions: Record<WrappedTheme, string>;
    research?: {
      messages: number;
      days: number;
      searches: number;
      exchanges: number;
      notes: number;
      cited: number;
      director?: string;
      investigations?: number;
      followUp?: boolean;
      activeMonths?: number;
      researchedMonths?: number;
    };
    months: string[];
  };
};
export type WrappedOverview = {
  year: number;
  window: number;
  minimum: number;
  tenure: number;
  rows: WrappedRow[];
};
