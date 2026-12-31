import { resolve } from "node:path";
import { type Config, unreadConfigKeys } from "../config/config.ts";
import { initRegistryFromConfig } from "../integrations/registry.ts";
import { prepareDataFolder, strayDatabasesNote } from "../util/data-migrate.ts";
import { installLogSink } from "../util/log-sink.ts";
import { log } from "../util/log.ts";
import { hardenHarnessPermissions } from "./harden-permissions.ts";

/**
 * What has to hold before the daemon opens anything: files only this account
 * can read, a data folder in the layout the code expects, the integrations
 * known, and a log to write to. It writes, so a start that is only being
 * tried (EDMUND_PREFLIGHT) returns before it.
 */
export function prepareProcess(config: Config): void {
  // Private umask and a sweep of what is already on disk: databases, logs,
  // secrets and the persona directory are for this account only.
  {
    const report = hardenHarnessPermissions(
      process.cwd(),
      resolve(config.paths.data_dir),
      resolve(config.paths.logs_dir),
    );
    if (report.errors.length > 0)
      console.warn("[boot] permission hardening", report.errors.join("; "));
  }
  // Before anything opens a database: a folder in the old layout is moved by
  // hand, with the services stopped, never guessed at.
  const strayDatabases = prepareDataFolder(resolve(config.paths.data_dir));
  // Build the integration registry from [integrations] before anything asks
  // for tools or runtimes.
  initRegistryFromConfig(config);
  // Under launchd the terminal is a file: printing there as well wrote every
  // line twice. With a terminal attached (`bun src/main.ts`) lines still print.
  // Every process this one starts logs to the same folder.
  process.env.EDMUND_LOGS_DIR = resolve(config.paths.logs_dir);
  const logPath = installLogSink(resolve(config.paths.logs_dir), "", "daemon.log", {
    echo: "tty",
    rotate: true,
    retentionDays: config.logs.retention_days,
  });
  console.log(`[edmund-harness] logging to ${logPath}`);
  if (strayDatabases.length > 0) console.warn(strayDatabasesNote(strayDatabases));
  const unread = unreadConfigKeys();
  if (unread.length > 0) log.warn("boot", "config.toml sets keys nothing reads", { keys: unread });
}

/** What this process hands on to the ones it starts, and to the modules that read it from the environment. */
export function exportEnvironment(config: Config): void {
  // Export keys into the daemon's own env so modules (transcribe-inbound,
  // etc.) that use openai-http can read them. MCP subprocesses still get
  // their own copy via toolEnv().
  process.env.EDMUND_OPENAI_KEY = config.keys.openai;
  process.env.EDMUND_GEMINI_KEY = config.keys.gemini;
  process.env.EDMUND_ELEVENLABS_KEY = config.keys.elevenlabs;
  // Sub-agent runners (spawn.ts → agent-runner.ts) read this so the whole
  // agent tree uses the same effort level as the main session.
  process.env.EDMUND_EFFORT = config.claude.effort;
  process.env.EDMUND_AGENT_EFFORT = config.claude.agent_effort ?? config.claude.effort;
  // Satellite one-shots (maintainer, ghost, judge, curator) have their own
  // knob and never inherit the turn effort; see [claude] background_effort.
  if (config.claude.background_effort) {
    process.env.EDMUND_BACKGROUND_EFFORT = config.claude.background_effort;
  } else {
    Reflect.deleteProperty(process.env, "EDMUND_BACKGROUND_EFFORT");
  }
  if (config.codex?.context_window_tokens) {
    process.env.EDMUND_CODEX_CONTEXT_WINDOW_TOKENS = String(config.codex?.context_window_tokens);
  } else {
    Reflect.deleteProperty(process.env, "EDMUND_CODEX_CONTEXT_WINDOW_TOKENS");
  }
}
