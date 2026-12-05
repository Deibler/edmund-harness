#!/usr/bin/env bun
/**
 * Does a lesson in view change what happens next? Read-only.
 *
 *   bun scripts/lesson-readout.ts [--days 14]
 *
 * From 2026-12-04 a recalled lesson is shown whole and every lesson a turn is
 * shown is recorded (`lesson shown`, logs/memory). This counts, over the last
 * N days:
 *
 *   - how many turns were shown a lesson, and how many lessons;
 *   - the lessons written, and which of them repeat an earlier one (cosine of
 *     0.90 or more with a lesson recorded on an earlier day; on the 410
 *     lessons of 2026-12-04, 13 of 13 such pairs were the same finding or its
 *     direct follow-up), split by whether the earlier one had been shown in
 *     that conversation in the day before and by what started the turn;
 *   - how many lesson writes worked the first time.
 *
 * How to read it was decided before the first run, so the result cannot be
 * argued into a yes:
 *
 *   - Repeats where the earlier lesson WAS shown: knowing is not enough, and
 *     how much a lesson is trusted (confirmations, corrections) may matter.
 *   - Repeats only where nothing was shown: the gap is getting a lesson to
 *     scheduled turns and to the moment a tool refuses, not how it is stored.
 *   - No repeats, and lessons are being shown: showing them whole was the fix.
 *
 * It names lessons by title and conversations by kind. It prints no message.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { makeProvider } from "../src/memory/embed-provider.ts";
import { normalize } from "../src/memory/vector-store.ts";
import { PERSONA_DIR } from "../src/model/persona.ts";
import { parseSubjectFile } from "../src/persona/domains.ts";
import { type ChannelRecord, defaultLogsDir, readChannel } from "../src/util/log-files.ts";

const REPEAT_AT = 0.9;
const TOOL = "remember_about_subject";

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
const days = Number(arg("--days") ?? 14);
const now = Date.now();
const sinceMs = now - days * 86_400_000;
const logs = defaultLogsDir();
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const sessionOf = (r: ChannelRecord) => r.session ?? String(r.fields?.session ?? "");
const kindOf = (session: string) => session.split(":").slice(0, 2).join(":") || "unknown";

// ── What each turn was shown ────────────────────────────────────────────
const shown = readChannel(logs, "memory", sinceMs)
  .filter((r) => r.tag === "recall" && r.msg === "lesson shown")
  .map((r) => ({
    at: Date.parse(r.ts),
    session: sessionOf(r),
    turn: r.turn ?? "",
    // "Lesson on <subject> (<verdict>): <title>", cut at 160 characters. A
    // lesson with no verdict has no bracket.
    title: flat(String(r.fields?.lesson ?? "")).replace(/^Lesson(?: on .*?)?(?: \([^)]*\))?: /, ""),
  }));
const turnsShown = new Set(shown.map((s) => `${s.session}|${s.turn || s.at}`));

// ── Lesson writes, and what started the turn each was made in ───────────
const toolLog = readChannel(logs, "tool", sinceMs).filter((r) => r.msg.includes(TOOL));
type Call = { at: number; session: string; title: string; ok: boolean | null };
const calls: Call[] = [];
for (const r of toolLog) {
  const session = sessionOf(r);
  if (r.msg.startsWith("→")) {
    const args = r.fields?.args as { title?: unknown } | undefined;
    calls.push({ at: Date.parse(r.ts), session, title: flat(String(args?.title ?? "")), ok: null });
  } else if (r.msg.startsWith("✓") || r.msg.startsWith("✗")) {
    const open = calls.find((c) => c.session === session && c.ok === null);
    if (open) open.ok = r.msg.startsWith("✓");
  }
}
const firstCalls = new Map<string, Call>();
for (const c of calls) if (!firstCalls.has(c.title)) firstCalls.set(c.title, c);
const written = new Map<string, Call>();
for (const c of calls) if (c.ok && !written.has(c.title)) written.set(c.title, c);

/** What began a turn: a message, or a fire by its kind (scheduled, agent-done, bg-job-done). */
type Start = { at: number; session: string; by: string };
const starts: Start[] = [
  ...readChannel(logs, "message", sinceMs)
    .filter((r) => r.msg.includes("←"))
    .map((r) => ({ at: Date.parse(r.ts), session: sessionOf(r), by: "message" })),
  ...readChannel(logs, "cron", sinceMs)
    .filter((r) => r.tag === "cron" && /^fire (?!ok\b|fail)/.test(r.msg))
    .map((r) => ({
      at: Date.parse(r.ts),
      session: sessionOf(r),
      by: r.msg.slice("fire ".length).split(" ")[0]!,
    })),
].sort((a, b) => a.at - b.at);
const startedBy = (c: Call): string => {
  let last: Start | undefined;
  for (const s of starts) {
    if (s.at > c.at) break;
    if (s.session === c.session) last = s;
  }
  return last?.by ?? "unknown";
};

// ── The lessons on disk, and which of the new ones repeat an older one ──
type Row = { title: string; recorded: string | null; text: string };
const lessons: Row[] = [];
const dir = join(PERSONA_DIR, "domains");
for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".md")) : []) {
  for (const l of parseSubjectFile(readFileSync(join(dir, f), "utf8")).lessons) {
    lessons.push({
      title: flat(l.title),
      recorded: l.recorded,
      text: `${l.title}\n${l.applies}\n${l.learned}`,
    });
  }
}
const sameTitle = (a: string, b: string) =>
  a.length > 0 && b.length > 0 && (a.startsWith(b.slice(0, 60)) || b.startsWith(a.slice(0, 60)));

const cfg = loadConfig();
const provider = makeProvider({
  provider: cfg.memory_recall.provider,
  model: cfg.memory_recall.model,
  dim: cfg.memory_recall.dim,
  ollamaEndpoint: cfg.memory_recall.ollama_endpoint,
  openaiKey: cfg.keys.openai,
});
const vecs: Float32Array[] = [];
for (let i = 0; i < lessons.length; i += 16) {
  const r = await provider.embed(lessons.slice(i, i + 16).map((l) => l.text));
  for (const v of r.vectors) vecs.push(normalize(v));
}
const cosine = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

type Repeat = { title: string; best: number; earlierShown: boolean; by: string; session: string };
const repeats: Repeat[] = [];
const byOrigin: Record<string, number> = {};
let traced = 0;
for (const [title, call] of written) {
  const i = lessons.findIndex((l) => sameTitle(l.title, title));
  if (i === -1) continue;
  traced++;
  const by = startedBy(call);
  byOrigin[by] = (byOrigin[by] ?? 0) + 1;
  const mine = lessons[i]!;
  if (!mine.recorded) continue;
  const twins = lessons
    .map((l, j) => ({ l, score: cosine(vecs[i]!, vecs[j]!) }))
    .filter((x) => x.l.recorded && x.l.recorded < mine.recorded! && x.score >= REPEAT_AT);
  if (twins.length === 0) continue;
  const earlierShown = shown.some(
    (s) =>
      s.session === call.session &&
      s.at <= call.at &&
      s.at >= call.at - 86_400_000 &&
      twins.some((t) => sameTitle(t.l.title, s.title)),
  );
  repeats.push({
    title,
    best: Math.max(...twins.map((t) => t.score)),
    earlierShown,
    by,
    session: kindOf(call.session),
  });
}

// ── The read-out ────────────────────────────────────────────────────────
const firstTryOk = [...firstCalls.values()].filter((c) => c.ok).length;
console.log(`Lessons, last ${days} days (logs in ${logs})\n`);
console.log(`Turns shown a lesson:        ${turnsShown.size} (${shown.length} lesson lines)`);
console.log(
  `Lesson writes:               ${calls.filter((c) => c.ok).length} of ${calls.length} calls succeeded`,
);
console.log(`Worked the first time:       ${firstTryOk} of ${firstCalls.size} lessons`);
console.log(
  `Lessons written:             ${written.size} (${traced} found on disk; started by ${
    Object.entries(byOrigin)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ") || "nothing"
  })`,
);
console.log(`Repeat an earlier lesson:    ${repeats.length} (cosine >= ${REPEAT_AT}, earlier day)`);
const was = repeats.filter((r) => r.earlierShown);
const wasNot = repeats.filter((r) => !r.earlierShown);
console.log(`  earlier one had been shown:  ${was.length}`);
console.log(
  `  earlier one not shown:       ${wasNot.length} (${wasNot.filter((r) => r.by === "message").length} in message turns, ${wasNot.filter((r) => r.by !== "message").length} in scheduled turns and wake-ups)`,
);
for (const r of repeats) {
  console.log(
    `    ${r.best.toFixed(2)} ${r.earlierShown ? "shown    " : "not shown"} ${r.by.padEnd(11)} ${r.session.padEnd(12)} ${r.title.slice(0, 70)}`,
  );
}
if (shown.length === 0) {
  console.log(
    "\nNo `lesson shown` record in this window: nothing can be concluded about shown lessons yet.",
  );
}
process.exit(0);
