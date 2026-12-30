#!/usr/bin/env bun
/**
 * Replay the missed-name check over hand-labelled group messages and print
 * how each threshold would have done. Run it after changing the questions,
 * the state, or the models: scores move with each, so a threshold is only
 * valid for what it was measured on.
 *
 *   bun scripts/addressing-calibrate.ts [labels.json ...]
 *
 * Labels default to every data/evals/addressing/labels*.json:
 *   {"labels": [{"row": <chat.db ROWID>, "label": "yes" | "yes-ish" | "optional" | "ambiguous" | "no"}]}
 * "optional" is said to him but needs no reply. Each row is rebuilt through the
 * live watcher's parser and checked as of its own moment (history before it,
 * the assistant's last message before it), with the same facts production sends.
 *
 * Results go to data/evals/addressing/calibration-<version>.json, with `rates`: the
 * measured table the daemon reads to turn a score into how often such a message
 * was really for him (see docs/group-addressing.md). Restart the daemon to pick
 * up a new table.
 *
 * Every answer is kept in that file and not asked for again, so a second run
 * after adding labels pays only for the new rows. A new row costs about $0.0001.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import {
  ADDRESS_QUESTIONS_VERSION,
  type AddressScores,
  type CandidateReason,
  addressQuestions,
  addressScore,
  addressState,
  assistantName,
  averageScores,
  candidateReason,
  opensWithOtherMember,
  rateBands,
  shouldWake,
} from "../src/gating/address-check.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { readMessage } from "../src/imessage/watcher.ts";
import { askJev } from "../src/jev/client.ts";
import { AddressBook } from "../src/sessions/address-book.ts";
import { ContactBook } from "../src/sessions/contacts.ts";

type Label = "yes" | "yes-ish" | "optional" | "ambiguous" | "no";
type Result = {
  row: number;
  label: Label;
  reason: CandidateReason | null;
  byModel: Record<string, AddressScores>;
  error?: string;
};

const config = loadConfig();
const { models, wake_threshold } = config.group_addressing;
const dir = join(config.paths.data_dir, "evals", "addressing");
const files =
  process.argv.length > 2
    ? process.argv.slice(2)
    : readdirSync(dir)
        .filter((f) => /^labels.*\.json$/.test(f))
        .map((f) => join(dir, f));
const labels = new Map<number, Label>();
for (const f of files) {
  const read = JSON.parse(readFileSync(f, "utf8")).labels as { row: number; label: Label }[];
  for (const { row, label } of read) labels.set(row, label);
}

const out = join(dir, `calibration-${ADDRESS_QUESTIONS_VERSION}.json`);
const kept = new Map<number, Record<string, AddressScores>>();
if (existsSync(out)) {
  const before = JSON.parse(readFileSync(out, "utf8")).results as Result[];
  for (const r of before) kept.set(r.row, r.byModel);
}

const chatDb = new ChatDb(config.paths.chat_db);
const contacts = new ContactBook(config.contacts, new AddressBook());
const questions = addressQuestions(assistantName(config));

let asked = 0;
let cost = 0;
const results: Result[] = await Promise.all(
  [...labels].map(async ([row, label]): Promise<Result> => {
    const msg = readMessage(chatDb, row);
    const reason = msg ? candidateReason(msg, chatDb, config) : null;
    const byModel = { ...kept.get(row) };
    if (!msg || !reason) return { row, label, reason: null, byModel };
    try {
      const facts = { opensWithOtherMember: opensWithOtherMember(msg, chatDb, contacts, config) };
      const state = addressState(msg, chatDb, config, facts);
      for (const model of models.filter((m) => !byModel[m])) {
        asked++;
        const res = await askJev(state, questions, {
          apiKey: config.keys.openrouter,
          model,
          zeroRetention: true,
        });
        cost += res.cost;
        byModel[model] = {
          addressed: Number(res.answers.addressed),
          wants_reply: Number(res.answers.wants_reply),
        };
      }
      return { row, label, reason, byModel };
    } catch (err) {
      return { row, label, reason, byModel, error: (err as Error).message };
    }
  }),
);

const scored = results.flatMap((r) => {
  const answers = models.map((m) => r.byModel[m]).filter((a) => a !== undefined);
  return r.reason && answers.length === models.length
    ? [{ ...r, reason: r.reason, scores: averageScores(answers) }]
    : [];
});

// The measured table: messages soon after he spoke, the only ones the streak
// budget prices. Ambiguous labels are left out of it. An "optional" message was
// said to him, so waking for it is not a misfire.
const rates = rateBands(
  scored
    .filter((r) => r.reason === "after-assistant" && r.label !== "ambiguous")
    .map((r) => ({ score: addressScore(r.scores), forHim: r.label !== "no" })),
);
writeFileSync(
  out,
  JSON.stringify({ version: ADDRESS_QUESTIONS_VERSION, models, rates, results }, null, 1),
);

const errors = results.filter((r) => r.error).length;
console.log(
  `${results.length} labelled rows, ${results.filter((r) => r.reason).length} candidates; ${asked} asked now ($${cost.toFixed(4)}), ${errors} without an answer`,
);
const missed = results.filter((r) => r.label === "yes" && !r.reason).length;
console.log(`"yes" rows that are not candidates: ${missed}`);

console.log("\nsoon after he spoke: how often each score band was for him");
for (const b of rates.filter((b) => b.n > 0)) {
  console.log(
    `  ${b.from.toFixed(1)}-${b.to.toFixed(1)}  ${String(b.yes).padStart(3)}/${String(b.n).padEnd(3)}  rate ${b.rate.toFixed(2)}`,
  );
}

console.log("\nthreshold | yes woken | yes-ish | optional | ambiguous | no woken");
for (const t of [0.4, 0.45, 0.5, 0.55, 0.6, 0.7]) {
  const cfg = { ...config, group_addressing: { ...config.group_addressing, wake_threshold: t } };
  const n = (l: Label) => {
    const of = scored.filter((r) => r.label === l);
    return `${of.filter((r) => shouldWake(r.scores, models.length, cfg)).length}/${of.length}`;
  };
  console.log(
    `${t.toFixed(2)}${t === wake_threshold ? " (set)" : "      "} | ${n("yes")} | ${n("yes-ish")} | ${n("optional")} | ${n("ambiguous")} | ${n("no")}`,
  );
}
console.log(`\nwritten to ${out}; restart the daemon to use the new rates`);
