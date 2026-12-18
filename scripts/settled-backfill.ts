#!/usr/bin/env bun
/**
 * Give a conversation's older notes names, so that what was closed long ago
 * is found when it comes up again (`src/persona/settled-backfill.ts`).
 *
 *   bun scripts/settled-backfill.ts people/<file>.md            what it would add
 *   bun scripts/settled-backfill.ts people/<file>.md --show     and each entry
 *   bun scripts/settled-backfill.ts people/<file>.md --write    add them
 *   bun scripts/settled-backfill.ts groups/<file>.md --batches 2
 *   bun scripts/settled-backfill.ts people/<file>.md --save /tmp/x.json --show
 *   bun scripts/settled-backfill.ts people/<file>.md --from /tmp/x.json --write
 *
 * A model does not answer the same way twice, so to write exactly what was
 * read, --save the entries of a dry run and --write --from that file: the
 * second run calls no model.
 *
 * Without --write nothing is changed. With it, entries younger than the
 * settled section's age floor go into the live file and older ones into the
 * archive; an entry already there under the same name is left alone, and a
 * run can be repeated. The archive is append-only: to take a run back, remove
 * the `## Settled (archived <date>)` sections it added.
 *
 * It calls the consolidation model once for each batch of notes (about 48,000
 * characters), three at a time. --show prints what the notes say, so it is
 * for the operator's own terminal.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { runModelOneShot } from "../src/model/one-shot.ts";
import { PERSONA_DIR } from "../src/model/persona.ts";
import { judgmentModel } from "../src/persona/maintainer.ts";
import {
  BACKFILL_PROMPT,
  type BackfillEntry,
  applyBackfill,
  backfillUserPrompt,
  batchNotes,
  describeEntry,
  parseBackfill,
  placeBackfill,
  readForBackfill,
} from "../src/persona/settled-backfill.ts";
import { recordSpend } from "../src/spend/ledger.ts";
import { easternDate } from "../src/util/clock.ts";

const CONCURRENCY = 3;
const TIMEOUT_MS = 300_000;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const name = args.find((a) => !a.startsWith("--"));
  if (!name) {
    console.error(
      "usage: bun scripts/settled-backfill.ts people/<file>.md [--show] [--write] [--batches N]",
    );
    return 2;
  }
  const flag = (f: string) => args.includes(f);
  const value = (f: string) => {
    const i = args.indexOf(f);
    return i === -1 ? null : (args[i + 1] ?? null);
  };
  const livePath = existsSync(name) ? resolve(name) : join(PERSONA_DIR, name);
  if (!existsSync(livePath)) {
    console.error(`no such file: ${livePath}`);
    return 2;
  }
  const config = loadConfig();
  const model = value("--model") ?? judgmentModel(config.people_maintainer);
  const { notes, existing } = readForBackfill(livePath);
  const found: BackfillEntry[] = [];
  let cost = 0;
  let failed = 0;
  const from = value("--from");
  if (from) {
    found.push(...parseBackfill(readFileSync(from, "utf8")));
    console.log(
      `${notes.length} dated notes; ${existing.length} entries settled already; ${found.length} entries read from ${from}, no model called`,
    );
  } else {
    let batches = batchNotes(notes);
    const limit = Number(value("--batches") ?? 0);
    // The newest notes are the ones most likely to come up again.
    if (limit > 0) batches = batches.slice(-limit);
    console.log(
      `${notes.length} dated notes in ${batches.length} batch(es); ${existing.length} entries settled already; model ${model}`,
    );
    const queue = batches.map((batch, i) => ({ batch, i }));
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const r = await runModelOneShot({
          args: [
            "--model",
            model,
            "--permission-mode",
            "bypassPermissions",
            "--append-system-prompt",
            BACKFILL_PROMPT,
          ],
          input: backfillUserPrompt("one conversation's notes", job.batch),
          timeoutMs: TIMEOUT_MS,
        });
        recordSpend(resolve(config.paths.data_dir), {
          sessionKey: "settled-backfill",
          subsystem: "maintainer",
          model: r.model ?? model,
          costUsd: r.costUsd,
          planTokens: r.planTokens,
          durMs: r.durationMs,
        });
        cost += r.costUsd ?? 0;
        if (!r.ok || !r.text) {
          failed += 1;
          console.log(`  batch ${job.i + 1}: failed (${r.error ?? "no answer"})`);
          continue;
        }
        const entries = parseBackfill(r.text);
        found.push(...entries);
        console.log(
          `  batch ${job.i + 1}: ${job.batch.length} notes (${job.batch[0]?.date} to ${job.batch.at(-1)?.date}) -> ${entries.length} entries`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
    const save = value("--save");
    if (save) {
      writeFileSync(save, `${JSON.stringify({ settled: found }, null, 1)}\n`);
      console.log(`saved ${found.length} proposed entries to ${save}`);
    }
  }

  const placed = placeBackfill(found, notes, existing, easternDate());
  console.log(
    [
      `proposed ${found.length}`,
      `no note of that date names it ${placed.ungrounded.length}`,
      `name settled already or repeated ${placed.duplicate.length}`,
      `a topic, not one thing ${placed.topics.length}`,
      `for the live file ${placed.live.length}`,
      `for the archive ${placed.archive.length}`,
      `failed batches ${failed}`,
      `cost $${cost.toFixed(2)}`,
    ].join("; "),
  );
  if (flag("--show")) {
    for (const [label, list] of [
      ["live", placed.live],
      ["archive", placed.archive],
      ["dropped, not grounded", placed.ungrounded],
      ["dropped, a topic", placed.topics],
    ] as const) {
      console.log(`\n${label}:`);
      for (const e of list) console.log(`  ${describeEntry(e)}`);
    }
  }
  if (!flag("--write")) {
    console.log("\nnothing written (pass --write to add them)");
    return 0;
  }
  const wrote = applyBackfill(livePath, placed);
  console.log(`\nwrote ${wrote.live} to the live file and ${wrote.archived} to the archive`);
  return 0;
}

if (import.meta.main) process.exit(await main());
