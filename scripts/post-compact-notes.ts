/**
 * Put a conversation's own notes back after every compaction.
 *
 * The second hook Claude Code runs under the `compact` matcher, beside
 * post-compact-thread.ts: that one re-adds what was said, this one what was
 * written down since the conversation's prompt was built, settled things
 * first (`src/persona/after-compaction.ts` has the measurement and the
 * reasoning), and where the stretch the summary replaced is kept in full
 * (`src/claude/work-record.ts`). Each hook's context has its own 10,000
 * characters.
 *
 * Run by the CLI as `bun <this file>`, with the worker's environment
 * (EDMUND_SESSION_KEY and EDMUND_TASK, EDMUND_DATA_DIR). It prints nothing on any failure:
 * a missing note must never cost the turn.
 */
import { recordNote } from "../src/claude/work-record.ts";
import { loadConfig } from "../src/config/config.ts";
import { notesAfterCompaction } from "../src/persona/after-compaction.ts";
import { threadFromEnv } from "../src/sessions/key.ts";

function main(): void {
  const sessionKey = threadFromEnv();
  if (!sessionKey) return;
  const dataDir =
    process.env.EDMUND_DATA_DIR ??
    loadConfig(process.env.EDMUND_CONFIG_PATH ?? "./config.toml").paths.data_dir;
  const additionalContext = [recordNote(process.env), notesAfterCompaction({ dataDir, sessionKey })]
    .filter(Boolean)
    .join("\n\n");
  if (!additionalContext) return;
  process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } })}\n`,
  );
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`post-compact-notes: ${(err as Error).message}\n`);
  }
  process.exit(0);
}
