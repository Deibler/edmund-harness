/**
 * What happens just before a conversation is compacted, by the harness or by
 * the CLI: the stretch about to be summarised is written to disk
 * (src/claude/work-record.ts), and the CLI's own compactions are told what to
 * keep.
 *
 * Claude Code adds what a `PreCompact` hook prints to the summariser's
 * instructions (measured on CLI 2.1.346, 2026-12-14: a phrase the hook asked
 * for was in the summary of an automatic compaction). The harness's
 * `/compact` carries the same text in the command, so for that one this
 * prints nothing and only writes the record.
 *
 * Run by the CLI as `bun <this file>`, with the hook's input as JSON on stdin
 * and the worker's environment. A record that cannot be written costs the
 * detail, never the compaction: whatever fails, the instructions are printed.
 */
import { COMPACT_INSTRUCTIONS } from "../src/claude/auto-compact.ts";
import { writeWorkRecord } from "../src/claude/work-record.ts";

export async function beforeCompaction(
  input: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ stdout: string; recordPath: string | null; error?: string }> {
  let trigger: unknown;
  let recordPath: string | null = null;
  let error: string | undefined;
  try {
    const hook = JSON.parse(input) as { trigger?: unknown; transcript_path?: unknown };
    trigger = hook.trigger;
    const dir = env.EDMUND_SANDBOX_PATH;
    if (dir && typeof hook.transcript_path === "string") {
      recordPath = writeWorkRecord({ transcriptPath: hook.transcript_path, dir });
    }
  } catch (err) {
    error = (err as Error).message;
  }
  return { stdout: trigger === "manual" ? "" : `${COMPACT_INSTRUCTIONS}\n`, recordPath, error };
}

if (import.meta.main) {
  const done = await beforeCompaction(await Bun.stdin.text());
  if (done.error) process.stderr.write(`pre-compact: ${done.error}\n`);
  process.stdout.write(done.stdout);
  process.exit(0);
}
