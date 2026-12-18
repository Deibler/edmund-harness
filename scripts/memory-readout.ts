#!/usr/bin/env bun
/**
 * Is what the assistant knows in front of it when it acts? Read-only.
 *
 *   bun scripts/memory-readout.ts [--days 7]
 *
 * On 2026-12-14 the answer was measured by hand and was no: notes were
 * written within hours and then shown 19 of 158 at a time, three rules had
 * left a list of ten with nothing contradicting them, and one conversation
 * was told the same dead lead three times. This prints the same measures, so
 * the next reading is a command and not an afternoon.
 *
 * Now (from the files):
 *   - how much of each long person and group file the prompt's copy shows,
 *     section by section;
 *   - how many things are settled, live and archived, and how many rules
 *     are standing.
 * Over the last N days (from the logs):
 *   - notes written, by what their receipt said about being in view;
 *   - settled entries written by the tool, and shown (beside a tool result,
 *     or for a message that named one);
 *   - consolidation passes, and what became of the rules in them;
 *   - compactions, the harness's own and the CLI's;
 *   - turns that got nothing from recall;
 *   - incoming messages that read as "you already told me that".
 *
 * How to read it was decided before the first run:
 *   - Receipts saying NOT in view should be rare. Many of them means notes
 *     are still being written where nobody will see them.
 *   - Rules displaced with few contradicted is the list holding. A pass
 *     that revises most of a list each time is rewording, not learning.
 *   - Settled entries shown is not a score. Read a sample of the `settled
 *     shown` lines (logs/memory): an entry that keeps appearing beside
 *     ordinary work has too plain a name, and should be settled again under
 *     a narrower one.
 *   - The last count is the outcome, and it is small numbers: one or two a
 *     week is the level it was at when this was built.
 *
 * It prints counts and section names. It prints no note and no message.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { decodeMessageText } from "../src/imessage/decode.ts";
import { subjectBudgetBytes } from "../src/model/context.ts";
import { GROUPS_DIR, PEOPLE_DIR } from "../src/model/persona.ts";
import { coverageBySection } from "../src/persona/in-view.ts";
import { allSettled } from "../src/persona/settled.ts";
import { readStanding } from "../src/persona/standing.ts";
import { defaultLogsDir, readChannel, readOpsLog } from "../src/util/log-files.ts";

/** Words that read as "you are repeating yourself". Counted, never printed. */
export const REPEAT_COMPLAINT =
  /(already (told|said|discussed|asked|answered|covered|went over|mentioned)|we (already|just) (discussed|talked|went|did|covered)|(told|said) (you|u) (this|that|already|before)|you (keep|kept) (bringing|saying|asking|suggesting|repeating|sending|pitching)|stop (bringing|suggesting|repeating)|how many times|do(n'?t| not) (you|u) remember|(i|we) (literally )?just (told|said)|repeat(ing|ed)? (yourself|the same))/i;

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".md") && n !== "README.md")
    .map((n) => join(dir, n));
}

function now(config: ReturnType<typeof loadConfig>): void {
  const kinds = [
    { label: "person files", dir: PEOPLE_DIR, budget: subjectBudgetBytes(false, config) },
    { label: "group files", dir: GROUPS_DIR, budget: subjectBudgetBytes(true, config) },
  ];
  let settledLive = 0;
  let settledArchived = 0;
  let settledFiles = 0;
  let standing = 0;
  for (const kind of kinds) {
    const files = filesIn(kind.dir);
    const totals = new Map<string, { shown: number; total: number }>();
    let over = 0;
    for (const path of files) {
      const body = readFileSync(path, "utf8");
      const entries = allSettled(path);
      if (entries.length > 0) settledFiles += 1;
      settledLive += entries.filter((e) => !e.archived).length;
      settledArchived += entries.filter((e) => e.archived).length;
      standing += readStanding(body).length;
      if (Buffer.byteLength(body, "utf8") <= kind.budget) continue;
      over += 1;
      for (const c of coverageBySection(body, kind.budget, kind.dir === GROUPS_DIR)) {
        const t = totals.get(c.section) ?? { shown: 0, total: 0 };
        t.shown += c.shown;
        t.total += c.total;
        totals.set(c.section, t);
      }
    }
    console.log(
      `${kind.label}: ${files.length}, of which ${over} are over the prompt's ${Math.round(kind.budget / 1024)} KB`,
    );
    const rows = [...totals].filter(([, t]) => t.total > 0).sort((a, b) => b[1].total - a[1].total);
    for (const [section, t] of rows) {
      console.log(
        `  ${section.padEnd(24)} ${String(t.shown).padStart(4)} of ${t.total} entries shown`,
      );
    }
  }
  console.log(
    `settled: ${settledLive} live and ${settledArchived} archived, in ${settledFiles} files; standing rules: ${standing}`,
  );
}

function tally<T extends string>(): { add: (k: T, n?: number) => void; text: () => string } {
  const counts = new Map<T, number>();
  return {
    add: (k, n = 1) => counts.set(k, (counts.get(k) ?? 0) + n),
    text: () =>
      [...counts]
        .sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${k} ${n}`)
        .join(", ") || "none",
  };
}

function receiptKind(reply: string): string {
  if (reply.includes("does not fit the next prompt rebuild")) return "omitted on rebuild";
  if (reply.includes("fits the next prompt rebuild")) return "included on rebuild";
  if (reply.includes("NOT in view")) return "NOT in view";
  if (reply.includes("in view for now")) return "in view for now";
  if (reply.includes("in your notes for this conversation")) return "in view";
  if (reply.includes("not of this conversation")) return "another conversation's file";
  return "no statement (before this change)";
}

function overDays(days: number, config: ReturnType<typeof loadConfig>): void {
  const logsDir = defaultLogsDir();
  const sinceMs = Date.now() - days * 86_400_000;

  const receipts = tally<string>();
  let notes = 0;
  let settledOk = 0;
  let settledRefused = 0;
  for (const r of readChannel(logsDir, "tool", sinceMs)) {
    const reply = String(r.fields?.reply ?? "");
    if (r.msg === "✓ remember_about_person") {
      notes += 1;
      receipts.add(receiptKind(reply));
    } else if (r.msg === "✓ settle") {
      if (reply.startsWith("not saved")) settledRefused += 1;
      else settledOk += 1;
    }
  }
  console.log(`notes written with remember_about_person: ${notes} (${receipts.text()})`);
  console.log(`settle calls: ${settledOk} written, ${settledRefused} refused`);

  const where = tally<string>();
  const distinct = new Set<string>();
  let shownLines = 0;
  let shownArchived = 0;
  const passes = {
    n: 0,
    kept: 0,
    revised: 0,
    added: 0,
    restored: 0,
    displaced: 0,
    contradicted: 0,
  };
  let passesBefore = 0;
  for (const r of readChannel(logsDir, "memory", sinceMs)) {
    if (r.tag === "settled" && r.msg === "settled shown") {
      shownLines += 1;
      where.add(r.fields?.tool === "(incoming message)" ? "for a message" : "beside a tool result");
      for (const e of (r.fields?.entries as string[] | undefined) ?? []) distinct.add(e);
      shownArchived += Number(r.fields?.archived ?? 0);
    } else if (r.tag === "persona-consolidate" && r.msg === "operating principles updated") {
      if (r.fields?.kept === undefined) {
        passesBefore += 1;
        continue;
      }
      passes.n += 1;
      passes.kept += Number(r.fields.kept ?? 0);
      passes.revised += Number(r.fields.revised_rules ?? 0);
      passes.added += Number(r.fields.added ?? 0);
      passes.restored += Number(r.fields.restored ?? 0);
      passes.displaced += Number(r.fields.displaced ?? 0);
      passes.contradicted += Number(r.fields.contradicted ?? 0);
    }
  }
  console.log(
    `settled entries shown: ${shownLines} times (${where.text()}), ${distinct.size} different entries, ${shownArchived} from an archive`,
  );
  const before =
    passesBefore > 0 ? `; ${passesBefore} more ran before rules were accounted for` : "";
  console.log(
    `consolidation passes: ${passes.n} (rules kept ${passes.kept}, revised ${passes.revised}, added ${passes.added}, restored ${passes.restored}, moved to standing ${passes.displaced}, dropped as contradicted ${passes.contradicted})${before}`,
  );

  const compactions = tally<string>();
  for (const r of readChannel(logsDir, "model", sinceMs)) {
    if (r.tag === "claude-worker" && r.msg === "compacted") {
      compactions.add(String(r.fields?.trigger ?? "unknown"));
    }
  }
  console.log(`compactions: ${compactions.text()}`);

  const turns = { dm: 0, dmEmpty: 0, group: 0, groupEmpty: 0 };
  for (const line of readOpsLog(logsDir, sinceMs).split("\n")) {
    const m = /\[inbound\] (dm|group):\S+ .*\brecall=(\S+)/.exec(line);
    if (!m) continue;
    const empty = m[2] === "0";
    if (m[1] === "dm") {
      turns.dm += 1;
      if (empty) turns.dmEmpty += 1;
    } else {
      turns.group += 1;
      if (empty) turns.groupEmpty += 1;
    }
  }
  console.log(
    `turns with nothing from recall: direct ${turns.dmEmpty} of ${turns.dm}, group ${turns.groupEmpty} of ${turns.group}`,
  );

  try {
    const db = new Database(config.paths.chat_db, { readonly: true });
    const apple = (sinceMs / 1000 - 978_307_200) * 1e9;
    const rows = db
      .query(
        `SELECT m.text AS text, m.attributedBody AS body, c.style AS style
           FROM message m
           JOIN chat_message_join j ON j.message_id = m.ROWID
           JOIN chat c ON c.ROWID = j.chat_id
          WHERE m.is_from_me = 0 AND m.associated_message_type = 0 AND m.date > ?`,
      )
      .all(apple) as { text: string | null; body: Uint8Array | null; style: number }[];
    let dm = 0;
    let group = 0;
    for (const row of rows) {
      if (!REPEAT_COMPLAINT.test(decodeMessageText(row.text, row.body))) continue;
      if (row.style === 43) group += 1;
      else dm += 1;
    }
    db.close();
    console.log(
      `incoming messages that read as "you already told me": direct ${dm}, group ${group}, of ${rows.length} (a pattern match: read them before believing a rise)`,
    );
  } catch (err) {
    console.log(`incoming messages: could not read the message store (${(err as Error).message})`);
  }
}

if (import.meta.main) {
  const at = process.argv.indexOf("--days");
  const days = Math.max(1, Number(at === -1 ? 7 : process.argv[at + 1]) || 7);
  const config = loadConfig();
  console.log("NOW");
  now(config);
  console.log(`\nLAST ${days} DAYS`);
  overDays(days, config);
}
