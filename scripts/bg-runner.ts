#!/usr/bin/env bun
/**
 * Generic detached runner for background tool jobs.
 *
 * Env inputs (set by spawnBgJob):
 *   BG_JOB_ID, BG_TOOL_NAME, BG_TOOL_ARGS_JSON,
 *   BG_SESSION_KEY, BG_SANDBOX_PATH,
 *   EDMUND_DATA_DIR, EDMUND_CONFIG_PATH
 *
 * Lifecycle:
 *   1. Mark bg_job row as running (pid=self)
 *   2. Look up executor from BG_EXECUTORS registry by BG_TOOL_NAME
 *   3. Execute — saves output to the sandbox where applicable
 *   4. Update row with status=done|failed + result path/summary
 *   5. Wake the conversation that started it (src/background/wake-up.ts)
 */

import { BG_EXECUTORS, settleIndexing } from "../src/background/registry.ts";
import { BgJobStore } from "../src/background/store.ts";
import { wakeForToolJob } from "../src/background/wake-up.ts";
import { loadConfig } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { installLogSinkFromEnv } from "../src/util/log-sink.ts";
import { log } from "../src/util/log.ts";

const jobId = must("BG_JOB_ID");
const toolName = must("BG_TOOL_NAME");
const argsJson = must("BG_TOOL_ARGS_JSON");
const sessionKey = must("BG_SESSION_KEY");
const sandboxPath = must("BG_SANDBOX_PATH");
const dataDir = must("EDMUND_DATA_DIR");
const configPath = must("EDMUND_CONFIG_PATH");

installLogSinkFromEnv(`bg[${jobId}] `, { session: `bg:${jobId}` });
log.info("bg", "runner starting", { id: jobId, tool: toolName });

const bgStore = new BgJobStore(dataDir);

/**
 * Every way out of here wakes the conversation, from the row `finish` has just
 * settled: it must never be left waiting because an executor threw or the
 * config did not load.
 */
function wake(): void {
  try {
    wakeForToolJob(bgStore, new CronStore(dataDir), jobId);
  } catch (err) {
    log.error("bg", "wake-up failed", { id: jobId, err: String(err).slice(0, 200) });
  }
}

// Catch-alls: if the process is killed unexpectedly, at least try to
// mark failed + fire a wake-up before exiting.
process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  log.error("bg", "uncaughtException", { id: jobId, err: msg.slice(0, 200) });
  try {
    bgStore.finish(jobId, "failed", null, null, `uncaught: ${msg}`);
  } catch {}
  wake();
  process.exit(3);
});
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  log.error("bg", "unhandledRejection", { id: jobId, err: msg.slice(0, 200) });
  try {
    bgStore.finish(jobId, "failed", null, null, `unhandled rejection: ${msg}`);
  } catch {}
  wake();
  process.exit(4);
});

bgStore.setRunning(jobId, process.pid);

const started = Date.now();

try {
  const executor = BG_EXECUTORS[toolName];
  if (!executor) {
    throw new Error(
      `Unknown tool: ${toolName}. Registered: ${Object.keys(BG_EXECUTORS).join(", ")}`,
    );
  }

  const config = loadConfig(configPath);
  const args = JSON.parse(argsJson) as Record<string, unknown>;

  const result = await executor(args, { config, sandboxPath, sessionKey, dataDir });
  const durMs = Date.now() - started;

  bgStore.finish(jobId, "done", result.resultPath, result.summary, null);
  log.info("bg", "runner done", { id: jobId, dur_ms: durMs, path: result.resultPath });

  wake();
  // Indexing the result for recall is still running; the conversation is
  // already awake, so waiting here costs nobody anything.
  await settleIndexing(20_000);
  process.exit(0);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  const durMs = Date.now() - started;
  bgStore.finish(jobId, "failed", null, null, msg);
  log.error("bg", "runner failed", { id: jobId, dur_ms: durMs, err: msg });
  wake();
  process.exit(1);
}

function must(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[bg-runner] missing env: ${name}`);
    process.exit(2);
  }
  return v;
}
