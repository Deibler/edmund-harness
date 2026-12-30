#!/usr/bin/env bun
/**
 * Tune when he joins in on a group conversation nobody brought him into
 * (`[chip_in]`, docs/chip-in.md). Whether a moment is right is a matter of
 * taste, so the measure is what the people in the chat would have wanted.
 *
 *   bun scripts/chip-in-tune.ts collect [days]   find real moments and score them once
 *   bun scripts/chip-in-tune.ts label [port]     say yes, either way or no to each, in a browser
 *   bun scripts/chip-in-tune.ts again [port]     ask a mix of the labelled ones a second time
 *   bun scripts/chip-in-tune.ts report           how each threshold would have done
 *   bun scripts/chip-in-tune.ts propose [n]      have him answer n more moments, several times each
 *   bun scripts/chip-in-tune.ts choose [port]    pick the line to send, or no response
 *   bun scripts/chip-in-tune.ts picks            what was picked
 *   bun scripts/chip-in-tune.ts examples         show him the answers when he may join in
 *
 * Everything stays in data/evals/chip-in/ (gitignored). The labelling page
 * answers on this machine only, shows no scores, and stops when told it is
 * finished. A standard moves while one labels (the first time this was used, yes
 * went from 14 of the first 30 to 6 of the last 39), so `again` asks some of the
 * early and some of the late ones afresh; the newer answer counts, and `report`
 * says how often the two agree. Collecting costs about $0.0001 a moment; a moment already scored
 * is not paid for again.
 *
 * Whether to speak turned out to hang on the line: of the moments first
 * labelled yes, three quarters came with one, and no moment labelled no did. So
 * `propose` runs his own turn on a past moment several times over, and `choose`
 * shows what came out beside "No response". It is the turn he would have had:
 * his prompt for that group, the live message with the thread and what recall
 * would have found by then, his model and effort. Two things differ. He gets web
 * search and page reading and no other tool, so nothing can be sent or changed
 * and he cannot look up what was said next; and he starts without the group's
 * running conversation, which already holds what came after. Each `propose` adds
 * moments nobody has answered. Answers stay with the lines they were given for.
 *
 * The answers are also what he is shown (src/gating/chip-in-examples.ts): each
 * group its own, a few at a time. Finishing either page writes them, and so does
 * `examples`. A line with a <placeholder> in it describes one and is left out;
 * list the rows of any other that does in data/evals/chip-in/not-examples.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Deps } from "../src/channels/deps.ts";
import { buildEnvelope } from "../src/channels/envelope.ts";
import { buildHistoryBundle, groupRoster } from "../src/channels/history.ts";
import { keepQuietVeto, sanitizeOutbound } from "../src/channels/sanitize-outbound.ts";
import { loadConfig } from "../src/config/config.ts";
import { addressState, assistantName } from "../src/gating/address-check.ts";
import { isAssistantMentioned } from "../src/gating/allowlist.ts";
import {
  type ChipInExample,
  chipInExamples,
  writeChipInExamples,
} from "../src/gating/chip-in-examples.ts";
import {
  type ChipInAnswer,
  askChipIn,
  chipInScore,
  isLiveWithoutHim,
} from "../src/gating/chip-in.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { getRecentMessages } from "../src/imessage/history.ts";
import { getChatDisplayName, getGroupParticipants } from "../src/imessage/participants.ts";
import type { ChipInKind } from "../src/imessage/types.ts";
import { readMessage } from "../src/imessage/watcher.ts";
import { type AutoRecallResult, autoRecall } from "../src/memory/auto-recall.ts";
import { makeProvider } from "../src/memory/embed-provider.ts";
import { VectorStore } from "../src/memory/vector-store.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { runModelOneShot } from "../src/model/one-shot.ts";
import { sandboxDir } from "../src/persona/sandbox.ts";
import { AddressBook } from "../src/sessions/address-book.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { groupKeyFor } from "../src/sessions/key.ts";
import { skillIndexFor } from "../src/skills/index-text.ts";
import { choosePage, labelPage } from "./chip-in-label-page.ts";

type Label = "yes" | "either" | "no";
type Moment = { row: number; chat: string; burst: number; byModel: Record<string, ChipInAnswer> };
type Answer = { label: Label; line?: string; at: string };
/** The newest answer to each moment, with the ones before it. */
type Labelled = Record<string, Answer & { earlier?: Answer[] }>;
type Proposal = {
  text: string;
  /** How it came about. `turn`: his own turn, with how many of them said it. */
  way: string;
  rank: number;
  times?: number;
};
type Proposed = {
  row: number;
  chat: string;
  options: Proposal[];
  /** His turns on this moment, and how many of them stayed quiet. */
  turns?: number;
  quiet?: number;
  score?: number;
  kind?: ChipInKind | null;
};
/** `line` null: no response. `own`: a line typed in instead. */
type Choice = { line: string | null; own?: string; at: string };

const config = loadConfig(process.env.EDMUND_CONFIG ?? "./config.toml");
const dataDir = process.env.CHIP_IN_DATA ?? config.paths.data_dir;
const dir = join(dataDir, "evals", "chip-in");
const momentsPath = join(dir, "moments.json");
const labelsPath = join(dir, "labels.json");
const linesPath = join(dir, "lines.json");
const choicesPath = join(dir, "choices.json");
const read = <T>(path: string, empty: T): T =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : empty;
const chatDb = new ChatDb(config.paths.chat_db);
const { models } = config.chip_in;
/** Moments in one sitting, and at most this many from one conversation. */
const FIRST_SITTING = 30;
const PER_CONVERSATION = 3;
/** Moments asked a second time. */
const SECOND_SITTING = 30;
/** Moments he answers in one go, and turns he takes on each. */
const PROPOSE_FOR = 20;
const PROPOSE_DAYS = 120;
const TURNS_EACH = 4;
/** What a rehearsal is told on top of a live turn. */
const REHEARSAL =
  "(A rehearsal: nothing you write here is sent. Web search and page reading are the only tools that work in it. If you would send a picture, write [picture: what it shows].)";

/** Every pause in a live group conversation he had no part in, oldest first. */
function livePauses(days: number): { row: number; ms: number; chat: string }[] {
  const rows = chatDb
    .query<{ row: number; ms: number; me: number; chat: string }>(
      `SELECT m.ROWID AS row, m.date / 1000000 + 978307200000 AS ms, m.is_from_me AS me, c.guid AS chat
         FROM message m
         JOIN chat_message_join j ON j.message_id = m.ROWID
         JOIN chat c ON c.ROWID = j.chat_id
        WHERE m.date > ? AND c.style = 43
          AND (m.associated_message_type IS NULL OR m.associated_message_type = 0)
        ORDER BY m.ROWID`,
    )
    .all((Date.now() - days * 86_400_000 - 978_307_200_000) * 1_000_000);
  // Only where talk paused as long as he waits before speaking.
  const next = new Map<string, number>();
  const pauses = [];
  for (const r of rows.reverse()) {
    const after = next.get(r.chat);
    next.set(r.chat, r.ms);
    if (!r.me && (after === undefined || after - r.ms >= config.chip_in.pause_seconds * 1000))
      pauses.push(r);
  }
  return pauses.reverse().filter((p) => {
    const msg = readMessage(chatDb, p.row);
    if (!msg || isAssistantMentioned(msg.text, config.identity.names)) return false;
    return isLiveWithoutHim(msg, chatDb, config);
  });
}

async function collect(days: number): Promise<void> {
  const kept = new Map(read<Moment[]>(momentsPath, []).map((m) => [m.row, m]));
  const found: Moment[] = [];
  const lastIn = new Map<string, { ms: number; burst: number; n: number }>();
  let burst = 0;
  for (const p of livePauses(days)) {
    let here = lastIn.get(p.chat);
    if (!here || p.ms - here.ms > 20 * 60_000) here = { ms: p.ms, burst: ++burst, n: 0 };
    here.ms = p.ms;
    lastIn.set(p.chat, here);
    if (!kept.has(p.row) && ++here.n > PER_CONVERSATION) continue;
    const byModel = kept.get(p.row)?.byModel ?? {};
    found.push({ row: p.row, chat: p.chat, burst: here.burst, byModel });
  }
  let cost = 0;
  let failed = 0;
  await Promise.all(
    found.map(async (m) => {
      const missing = models.filter((id) => !m.byModel[id]);
      if (missing.length === 0) return;
      const state = addressState(readMessage(chatDb, m.row)!, chatDb, config);
      const res = await askChipIn(state, assistantName(config), missing, config.keys.openrouter);
      Object.assign(m.byModel, res.byModel);
      cost += res.cost;
      if (res.error) failed++;
    }),
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(momentsPath, JSON.stringify(found));
  console.log(
    `${found.length} moments from ${burst} conversations over ${days} days; asked for $${cost.toFixed(4)}, ${failed} incomplete`,
  );
}

const scored = () =>
  read<Moment[]>(momentsPath, []).flatMap((m) => {
    const answers = models.map((id) => m.byModel[id]).filter((a) => a !== undefined);
    return answers.length === models.length ? [{ ...m, ...chipInScore(answers) }] : [];
  });

/** An even spread over the scores first, from different conversations, so a
 *  short sitting says something about every threshold. */
function sittingOrder(): number[] {
  const byScore = scored().sort((a, b) => a.score - b.score);
  const first: typeof byScore = [];
  const used = new Set<number>();
  for (let i = 0; i < FIRST_SITTING; i++) {
    const from = Math.floor((i * byScore.length) / FIRST_SITTING);
    const to = Math.floor(((i + 1) * byScore.length) / FIRST_SITTING);
    const slice = byScore.slice(from, to).filter((m) => !first.includes(m));
    const pick = slice.find((m) => !used.has(m.burst)) ?? slice[0];
    if (!pick) continue;
    used.add(pick.burst);
    first.push(pick);
  }
  const shuffled = (list: typeof byScore) => [...list].sort((a, b) => mixed(a.row) - mixed(b.row));
  const rest = byScore.filter((m) => !first.includes(m));
  return [...shuffled(first), ...shuffled(rest)].map((m) => m.row);
}

/** Half from the first third that was labelled and half from the rest, each an
 *  even spread over the scores. The same ones every time it is asked. */
function secondRound(labels: Labelled): Set<number> {
  const firstAt = (row: number) => labels[row]!.earlier?.[0]?.at ?? labels[row]!.at;
  const done = scored()
    .filter((m) => labels[m.row])
    .sort((a, b) => firstAt(a.row).localeCompare(firstAt(b.row)));
  const early = Math.ceil(done.length / 3);
  const spread = (list: typeof done, n: number) => {
    const byScore = [...list].sort((a, b) => a.score - b.score);
    return Array.from({ length: Math.min(n, byScore.length) }, (_, i) =>
      Math.floor(((i + 0.5) * byScore.length) / Math.min(n, byScore.length)),
    ).map((i) => byScore[i]!.row);
  };
  const half = SECOND_SITTING / 2;
  return new Set([...spread(done.slice(0, early), half), ...spread(done.slice(early), half)]);
}

const contacts = new ContactBook(config.contacts, new AddressBook());
const name = assistantName(config);
const person = (handle: string) => contacts.label(handle) ?? `Number ending ${handle.slice(-4)}`;
const whoIsIn = (guid: string) =>
  getGroupParticipants(chatDb, guid)
    .map((h) => person(h).split(" ")[0])
    .join(", ");

/** The last few messages up to a moment, as the pages show them. */
function view(row: number) {
  const msg = readMessage(chatDb, row);
  if (!msg) return [];
  const lines = getRecentMessages(chatDb, msg.chatGuid, row + 1, 24)
    .filter((l) => !l.isTapback)
    .slice(-9);
  return [
    {
      row,
      chat: getChatDisplayName(chatDb, msg.chatGuid) ?? whoIsIn(msg.chatGuid),
      when: new Date(msg.timestampMs).toLocaleString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
      lines: lines.map((l, i) => ({
        from: l.fromMe ? name : person(l.fromHandle),
        me: l.fromMe,
        text: l.text.length > 260 ? `${l.text.slice(0, 260)} …` : l.text,
        gapMinutes: i === 0 ? 0 : (l.timestampMs - lines[i - 1]!.timestampMs) / 60_000,
      })),
    },
  ];
}

/** A page on this machine only, until it says it is finished. */
function serve(
  port: number,
  page: string,
  given: () => unknown,
  save: (body: unknown) => { saved: number } | string,
  finished: () => string,
): void {
  const host = `127.0.0.1:${port}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      // Another site open in the same browser can reach this port: only the
      // page itself, by its own name, is answered.
      const origin = req.headers.get("origin");
      if (req.headers.get("host") !== host || (origin && origin !== `http://${host}`))
        return new Response("not here", { status: 403 });
      const path = new URL(req.url).pathname;
      const headers = { "Cache-Control": "no-store" };
      if (req.method === "GET" && path === "/")
        return new Response(page, {
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
        });
      if (req.method === "GET" && path === "/moments") return Response.json(given(), { headers });
      if (req.method === "POST" && path === "/label") {
        const res = save(await req.json());
        return typeof res === "string"
          ? new Response(res, { status: 400 })
          : Response.json(res, { headers });
      }
      if (req.method === "POST" && path === "/done") {
        setTimeout(() => {
          console.log(finished());
          server.stop(true);
          process.exit(0);
        }, 200);
        return Response.json({ ok: true }, { headers });
      }
      return new Response("not found", { status: 404 });
    },
  });
  console.log(`answering at http://${host}/`);
}

function label(port: number, again = false): void {
  const known = new Set(read<Moment[]>(momentsPath, []).map((m) => m.row));
  const labels = read<Labelled>(labelsPath, {});
  const asked = again ? secondRound(labels) : null;
  const moments = sittingOrder().flatMap((row) => (asked && !asked.has(row) ? [] : view(row)));
  /** What the page may show as already answered: never a first answer while asking again. */
  const shown = () =>
    again ? Object.fromEntries(Object.entries(labels).filter(([, l]) => l.earlier)) : labels;
  const before = new Map(
    Object.entries(labels).map(([row, { earlier, ...answer }]) => [row, answer]),
  );
  const earlierAnswers = (row: string): { earlier?: Answer[] } => {
    const kept = labels[row]?.earlier;
    if (kept) return { earlier: kept };
    const first = before.get(row);
    return again && first ? { earlier: [first] } : {};
  };
  serve(
    port,
    labelPage(name, again ? SECOND_SITTING : FIRST_SITTING),
    () => ({ moments, labels: shown() }),
    (body) => {
      const b = body as { row: number; label: Label | null; line?: string };
      if (!known.has(b.row)) return "no such moment";
      if (b.label === null) delete labels[b.row];
      else if (["yes", "either", "no"].includes(b.label))
        labels[b.row] = {
          label: b.label,
          ...(b.line?.trim() ? { line: b.line.trim().slice(0, 300) } : {}),
          at: new Date().toISOString(),
          ...earlierAnswers(String(b.row)),
        };
      else return "no such label";
      writeFileSync(labelsPath, JSON.stringify(labels, null, 1));
      return { saved: Object.keys(labels).length };
    },
    () => `finished with ${Object.keys(labels).length} labels in ${labelsPath}; ${keepExamples()}`,
  );
}

/** By a hash of the row, so an order says nothing about the score or the date. */
const mixed = (n: number) => Math.imul(n ^ (n >>> 7), 2654435761) >>> 0;
/** Moments nobody has been asked about, from the groups where he was welcome,
 *  one from a conversation and away from any that was asked about before. */
function toPropose(n: number, asked: Set<number>): { row: number; ms: number; chat: string }[] {
  const labels = read<Labelled>(labelsPath, {});
  const pauses = livePauses(PROPOSE_DAYS);
  const liked = new Map<string, number>();
  for (const p of pauses) {
    const l = labels[p.row];
    if (l) liked.set(p.chat, (liked.get(p.chat) ?? 0) + (l.label === "no" ? -1 : 1));
  }
  const listed = config.chip_in.groups;
  const used = pauses.filter((p) => asked.has(p.row));
  const near = (p: (typeof pauses)[number], within: typeof pauses) =>
    within.some((t) => t.chat === p.chat && Math.abs(t.ms - p.ms) < 3 * 60 * 60_000);
  const pool = pauses
    .filter((p) => (listed.includes("*") ? (liked.get(p.chat) ?? 0) > 0 : listed.includes(p.chat)))
    // Something was written: a photo alone cannot be shown here.
    .filter((p) => !asked.has(p.row) && /[a-z0-9]/i.test(readMessage(chatDb, p.row)!.text))
    .sort((a, b) => mixed(a.row) - mixed(b.row));
  const taken: typeof pauses = [];
  for (const p of pool) if (taken.length < n && !near(p, used) && !near(p, taken)) taken.push(p);
  for (const p of pool) if (taken.length < n && !near(p, taken)) taken.push(p);
  return taken;
}

/** The turn he would have had at a past moment: its prompt, and its message. */
async function pastTurn(row: number, kind: ChipInKind | null, recall: Recall) {
  const msg = { ...readMessage(chatDb, row)!, chipIn: { kind } };
  const key = groupKeyFor(msg.chatGuid);
  const deps = { config, chatDb, contacts } as Deps;
  const past = getRecentMessages(chatDb, msg.chatGuid, row, 200).filter((l) => !l.isTapback);
  const lastSaid = past.filter((l) => l.fromMe).at(-1)?.timestampMs ?? 0;
  const history = buildHistoryBundle(msg, [msg], true, true, lastSaid, deps, key);
  const found = await recall(msg, history.shownSinceMs);
  const envelope = buildEnvelope({
    messages: [msg],
    senderLabel: person(msg.fromHandle),
    lastInboundMs: past.filter((l) => !l.fromMe).at(-1)?.timestampMs ?? null,
    isGroup: true,
    chipInExamples: chipInExamples(dataDir, msg.chatGuid, { row, ms: msg.timestampMs }),
    participants: groupRoster(key, msg.chatGuid, deps),
    chatName: getChatDisplayName(chatDb, msg.chatGuid),
    contacts,
    historyLines: history.lines,
    historyScope: history.scope,
    autoRecallSenderLines: found.senderInChatLines,
    autoRecallSenderLabel: person(msg.fromHandle),
    autoRecallLines: found.recentLines,
    autoRecallDeepLines: found.deepLines,
    autoRecallTimeLines: found.timeScopedLines,
    autoRecallTimeLabel: found.timeScopeLabel ?? undefined,
  });
  const prompt = buildRunSystemPrompt(
    {
      sessionKey: key,
      senderLabel: person(msg.fromHandle),
      senderHandle: msg.fromHandle,
      sandboxPath: sandboxDir(key),
      skillIndex: skillIndexFor({ config, dataDir: config.paths.data_dir, sessionKey: key }),
    },
    config,
  );
  return { envelope, prompt };
}

type Recall = (
  msg: { text: string; chatGuid: string; fromHandle: string; timestampMs: number },
  shownSinceMs?: number,
) => Promise<AutoRecallResult>;

/** What recall would have found at the time (`nowMs`), with a live turn's settings. */
function recallAsOf(): Recall {
  const mr = config.memory_recall;
  const store = new VectorStore(join(config.paths.data_dir, "db", mr.index_db));
  const provider = makeProvider({
    provider: mr.provider,
    model: mr.model,
    dim: mr.dim,
    ollamaEndpoint: mr.ollama_endpoint,
    openaiKey: config.keys.openai,
  });
  return (msg, shownSinceMs) =>
    autoRecall(msg.text, provider, store, {
      chatGuid: msg.chatGuid,
      limit: mr.auto_recall_limit,
      minScore: mr.auto_recall_min_score,
      selfNames: config.identity.names,
      excludeRecentMs: mr.auto_recall_window_hours * 3_600_000,
      excludeFromMs: shownSinceMs,
      deepSplitDays: mr.auto_recall_deep_split_days,
      deepLimit: mr.auto_recall_deep_limit,
      recencyHalfLifeMs: mr.auto_recall_recency_half_life_days * 86_400_000,
      recencyBoost: mr.auto_recall_recency_boost,
      senderHandle: msg.fromHandle,
      senderLimit: mr.auto_recall_sender_limit,
      mmrLambda: mr.auto_recall_mmr_lambda,
      dedupThreshold: mr.auto_recall_dedup_threshold,
      outsideContextBoost: mr.auto_recall_outside_context_boost,
      nowMs: msg.timestampMs,
      warmWaitMs: 60_000,
      speakerLabel: (h) => (h === "me" ? "You" : person(h)),
    });
}

async function propose(n: number): Promise<void> {
  const before = read<Proposed[]>(linesPath, []);
  const asked = new Set([
    ...Object.keys(read<Labelled>(labelsPath, {})).map(Number),
    ...before.map((p) => p.row),
  ]);
  const scoredNow = await Promise.all(
    toPropose(n + Math.ceil(n / 3), asked).map(async (m) => {
      const state = addressState(readMessage(chatDb, m.row)!, chatDb, config);
      const res = await askChipIn(state, name, models, config.keys.openrouter);
      const answers = models.flatMap((id) => res.byModel[id] ?? []);
      return {
        ...m,
        cost: res.cost,
        whole: answers.length === models.length,
        ...chipInScore(answers),
      };
    }),
  );
  // A live turn never starts on these.
  const moments = scoredNow.filter((m) => m.whole && m.kind !== "private").slice(0, n);
  const recall = recallAsOf();
  const jobs: { m: Proposed; envelope: string; prompt: string }[] = [];
  const fresh: Proposed[] = [];
  for (const { row, chat, score, kind } of moments) {
    const m: Proposed = { row, chat, options: [], turns: 0, quiet: 0, score, kind };
    fresh.push(m);
    const turn = await pastTurn(row, kind, recall);
    for (let i = 0; i < TURNS_EACH; i++) jobs.push({ m, ...turn });
  }
  let failed = 0;
  let cost = 0;
  const run = async ({ m, envelope, prompt }: (typeof jobs)[number]) => {
    const res = await runModelOneShot({
      args: [
        "--model",
        config.claude.model,
        "--effort",
        config.claude.effort,
        "--append-system-prompt",
        prompt,
        "--tools",
        "WebSearch,WebFetch",
        "--permission-mode",
        "bypassPermissions",
      ],
      input: `${envelope}\n\n${REHEARSAL}`,
      timeoutMs: 240_000,
      cwd: tmpdir(),
    });
    cost += res.costUsd ?? 0;
    if (!res.ok) {
      if (failed++ === 0) console.log(`first failure: ${res.error}`);
      return;
    }
    m.turns!++;
    const text = keepQuietVeto(res.text).vetoed ? "" : sanitizeOutbound(res.text).trim();
    // One line, whatever its full stops and capitals.
    const words = (t: string) =>
      t
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    const same = m.options.find((o) => words(o.text) === words(text));
    if (!text) m.quiet!++;
    else if (same) same.times!++;
    else m.options.push({ text, way: "turn", rank: m.options.length, times: 1 });
  };
  // One turn of each group first: the rest then read its prompt from the cache.
  const first = [...new Map(jobs.map((j) => [j.m.chat, j])).values()];
  await Promise.all(first.map(run));
  const rest = jobs.filter((j) => !first.includes(j));
  const worker = async () => {
    for (let job = rest.shift(); job; job = rest.shift()) await run(job);
  };
  await Promise.all(Array.from({ length: 10 }, worker));
  mkdirSync(dir, { recursive: true });
  writeFileSync(linesPath, JSON.stringify([...before, ...fresh], null, 1));
  const turns = fresh.reduce((sum, m) => sum + m.turns!, 0);
  console.log(
    `${fresh.length} more moments, ${turns} turns: quiet in ${fresh.reduce((sum, m) => sum + m.quiet!, 0)}, ${fresh.flatMap((m) => m.options).length} different lines, ${failed} failed; models $${cost.toFixed(2)}, scoring $${scoredNow.reduce((sum, m) => sum + m.cost, 0).toFixed(4)}`,
  );
}

function choose(port: number): void {
  const choices = read<Record<string, Choice>>(choicesPath, {});
  // What was answered in an earlier sitting stays answered, and out of sight.
  const proposed = read<Proposed[]>(linesPath, []).filter(
    (p) => p.options.length > 0 && !choices[p.row],
  );
  const known = new Map(proposed.map((p) => [p.row, p]));
  const moments = [...proposed]
    .sort((a, b) => mixed(a.row) - mixed(b.row))
    .flatMap((p) =>
      view(p.row).map((v) => ({
        ...v,
        // Mixed, so neither his favourite nor the way he was asked shows.
        options: p.options
          .map((o, i) => ({ text: o.text, at: mixed(p.row * 31 + i * 7919) }))
          .sort((a, b) => a.at - b.at)
          .map((o) => o.text),
      })),
    );
  serve(
    port,
    choosePage(name),
    () => ({ moments, choices }),
    (body) => {
      const b = body as { row: number; line: string | null; own?: string };
      const p = known.get(b.row);
      if (!p) return "no such moment";
      const own = b.own?.trim().slice(0, 300);
      if (b.line !== null && !p.options.some((o) => o.text === b.line)) return "no such line";
      choices[b.row] = {
        line: own ? null : b.line,
        ...(own ? { own } : {}),
        at: new Date().toISOString(),
      };
      writeFileSync(choicesPath, JSON.stringify(choices, null, 1));
      return { saved: Object.keys(choices).length };
    },
    () =>
      `finished with ${Object.keys(choices).length} choices in ${choicesPath}; ${keepExamples()}`,
  );
}

/** What he is shown from now on. A pick is the newer answer, so it outranks a label's line. */
function keepExamples(): string {
  const labels = read<Labelled>(labelsPath, {});
  const choices = read<Record<string, Choice>>(choicesPath, {});
  const not = new Set(read<number[]>(join(dir, "not-examples.json"), []));
  const byChat: Record<string, ChipInExample[]> = {};
  let kept = 0;
  for (const row of new Set([...Object.keys(labels), ...Object.keys(choices)].map(Number))) {
    const pick = choices[row];
    const line = pick ? (pick.own ?? pick.line) : labels[row]?.line;
    const msg = readMessage(chatDb, row);
    if (line === undefined || line?.includes("<") || not.has(row) || !msg) continue;
    const before = view(row)[0]!
      .lines.slice(-3)
      .map((l) => `${l.from}: ${l.text.replace(/\s+/g, " ").slice(0, 100)}`);
    byChat[msg.chatGuid] ??= [];
    byChat[msg.chatGuid]!.push({ row, ms: msg.timestampMs, before, line });
    kept++;
  }
  return `${kept} examples for ${Object.keys(byChat).length} groups in ${writeChipInExamples(dataDir, byChat)}`;
}

function picks(): void {
  const choices = read<Record<string, Choice>>(choicesPath, {});
  const labels = read<Labelled>(labelsPath, {});
  const rows = read<Proposed[]>(linesPath, []).flatMap((p) =>
    choices[p.row] ? [{ ...p, choice: choices[p.row]! }] : [],
  );
  const quiet = (r: (typeof rows)[number]) => r.choice.line === null && !r.choice.own;
  console.log(
    `${rows.length} answered: one of his ${rows.filter((r) => r.choice.line !== null).length}, their own ${rows.filter((r) => r.choice.own).length}, no response ${rows.filter(quiet).length}`,
  );
  for (const way of new Set(rows.flatMap((r) => r.options.map((o) => o.way)))) {
    const of = rows.filter((r) => r.options.some((o) => o.way === way));
    const chosen = of.flatMap((r) =>
      r.options.filter((o) => o.text === r.choice.line && o.way === way),
    );
    console.log(
      `${way}: ${of.length} moments, one of these lines picked in ${chosen.length}, no response in ${of.filter(quiet).length}`,
    );
  }
  const his = rows.filter((r) => r.turns);
  if (his.length > 0)
    console.log(
      `his own turns stayed quiet: ${his.filter(quiet).reduce((n, r) => n + r.quiet!, 0)}/${his.filter(quiet).reduce((n, r) => n + r.turns!, 0)} where no response was wanted, ${his.filter((r) => !quiet(r)).reduce((n, r) => n + r.quiet!, 0)}/${his.filter((r) => !quiet(r)).reduce((n, r) => n + r.turns!, 0)} where a line was`,
    );
  for (const was of ["yes", "either", "no", undefined] as (Label | undefined)[]) {
    const of = rows.filter((r) => labels[r.row]?.label === was);
    if (of.length > 0)
      console.log(
        `labelled ${was ?? "nothing"} before: no response ${of.filter(quiet).length}/${of.length}`,
      );
  }
}

function report(): void {
  const labels = read<Labelled>(labelsPath, {});
  const rows = scored().flatMap((m) =>
    labels[m.row] ? [{ ...m, label: labels[m.row]!.label }] : [],
  );
  const of = (l: Label) => rows.filter((r) => r.label === l);
  console.log(
    `${rows.length} labelled: yes ${of("yes").length}, either ${of("either").length}, no ${of("no").length}`,
  );
  const twice = rows.flatMap((r) => {
    const first = labels[r.row]!.earlier?.[0]?.label;
    return first ? [{ first, now: r.label }] : [];
  });
  if (twice.length > 0) {
    const same = twice.filter((t) => t.first === t.now).length;
    const flipped = twice.filter(
      (t) => t.first !== t.now && t.first !== "either" && t.now !== "either",
    );
    console.log(
      `asked twice ${twice.length}: same answer ${same}, yes and no swapped ${flipped.length}`,
    );
  }
  console.log("threshold | yes | either | no");
  for (let t = 0.4; t < 0.91; t += 0.05) {
    const n = (l: Label) => `${of(l).filter((r) => r.score >= t).length}/${of(l).length}`;
    const set = Math.abs(t - config.chip_in.threshold) < 0.001 ? " (set)" : "";
    console.log(`${t.toFixed(2)}${set} | ${n("yes")} | ${n("either")} | ${n("no")}`);
  }
}

const [command, arg] = process.argv.slice(2);
if (command === "collect") await collect(Number(arg ?? 60));
else if (command === "label") label(Number(arg ?? 4777));
else if (command === "again") label(Number(arg ?? 4777), true);
else if (command === "report") report();
else if (command === "propose") await propose(Number(arg ?? PROPOSE_FOR));
else if (command === "choose") choose(Number(arg ?? 4777));
else if (command === "picks") picks();
else if (command === "examples") console.log(keepExamples());
else
  console.log(
    "usage: bun scripts/chip-in-tune.ts collect [days] | label [port] | again [port] | report | propose [n] | choose [port] | picks | examples",
  );
