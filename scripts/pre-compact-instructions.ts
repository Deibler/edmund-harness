/**
 * Tell the CLI's own compactions what to keep.
 *
 * The harness's `/compact` carries its instructions in the command
 * (`COMPACT_INSTRUCTIONS`). The compactions the CLI starts by itself in the
 * middle of a turn carried none, and they are most of them: in one
 * conversation's week of 2026-12-07, 58 compactions, the majority automatic.
 * Claude Code adds what a `PreCompact` hook prints to the summariser's
 * instructions (measured on CLI 2.1.346, 2026-12-14: a phrase the hook asked
 * for was in the summary of an automatic compaction). Registered under the
 * `auto` matcher only, so a manual compaction is not told twice.
 *
 * Run by the CLI as `bun <this file>`. It reads nothing and cannot fail in a
 * way that matters: no output is a compaction with no instructions, which is
 * what every automatic one was before.
 */
import { COMPACT_INSTRUCTIONS } from "../src/claude/auto-compact.ts";

if (import.meta.main) {
  process.stdout.write(`${COMPACT_INSTRUCTIONS}\n`);
  process.exit(0);
}
