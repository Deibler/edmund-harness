import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCompactWindow } from "../claude/auto-compact.ts";
import type { Config } from "../config/config.ts";
import { allowsPrivateHosts, appNameOf, mayConnect } from "../connections/policy.ts";
import { SERVER_PREFIX } from "../connections/remote.ts";
import { sessionServers, sharedStore } from "../connections/servers.ts";
import * as intSettings from "../integrations/settings.ts";
import { type SessionTier, hostAccess, tierForSessionKey } from "../security/policy.ts";
import { conversationKey, taskOf } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { writeJsonState } from "../util/state-file.ts";
import { directClaudeEnv } from "./direct-env.ts";

// `src/mcp/server.ts` relative to this module (`src/model/mcp-config.ts`) —
// anchored via import.meta.url so the lookup doesn't break if a caller has
// a different cwd than the daemon.
const SERVER_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.ts");
const COMPUTER_USE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "mcp",
  "computer-use",
  "server.ts",
);

/**
 * MCP config bundle written once per process. Two variants:
 *
 *  - `default`: just the in-repo `edmund-harness` server. ~70% of turns
 *    don't need a browser, and chrome-devtools-mcp adds 500-1500ms of
 *    Puppeteer + Chrome connection setup on every cold worker spawn.
 *  - `withBrowser`: default + chrome-devtools. Used only when the
 *    incoming envelope looks like it needs browser control (see
 *    `envelopeNeedsBrowser` below).
 *
 * Per-turn selection: the runner picks one and includes the choice in
 * the worker's rebindKey so warm-reuse still works — a session that
 * recently sent a screenshot request stays bound to a withBrowser worker
 * and reuses Chrome across follow-ups.
 *
 * Tool-schema deferral: all MCP schemas defer, loading on demand when the
 * model calls (or ToolSearches) a tool. Measured 2026-07-28 on CLI
 * 2.1.220: the 36 RadarOmega tools alone cost ~20k tokens eager vs ~0
 * deferred; the full 125-tool loadout is ~40k+. The system prompt's tool
 * catalog (system-prompt.ts) is what teaches the model the tool NAMES +
 * usage. Looking a schema up is a request of its own, so the few tools most
 * turns want are exempt and load with the prompt (src/mcp/up-front.ts).
 *
 * This used to ride on the CLI default and silently stopped doing so. The
 * deferral budget is 10% of the CONTEXT WINDOW, so moving the persona to
 * `claude-opus-5[1m]` raised it from 20k (200k window) to 100k — the whole
 * loadout fit under it and every schema went back to loading eagerly, with
 * nothing in the logs to say so. `toolEnv` now pins the budget explicitly
 * rather than inheriting a window-relative default. Still do NOT set
 * ENABLE_TOOL_SEARCH=false or CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS in the
 * daemon's env — loadout-check.ts warns at boot if either leaks in.
 */
export type McpConfigPaths = {
  /** Operator sessions. */
  default: string;
  withBrowser: string;
  /** Contact-tier sessions: the same, minus configured servers whose
   *  `tiers` leave contacts out. */
  contact: string;
  contactWithBrowser: string;
  /** Guest sessions: the in-repo server ONLY. RadarOmega and chrome-devtools
   *  are foreign server processes that in-server filtering can't touch, so
   *  keeping them out of guest turns has to happen here, at the file. */
  guest: string;
};

/** Names the harness builds itself, plus the one Claude Code reserves. A
 *  configured server may not take one: it would silently replace, or be
 *  dropped in favour of, the built-in. */
const RESERVED_SERVER_NAMES = new Set([
  "edmund-harness",
  "radaromega",
  "computer",
  "computer-use",
  "chrome-devtools",
  "ghost",
]);

/**
 * `[mcp_servers]` from config.toml, in Claude Code's JSON shape, for one
 * session tier. Workers run with --strict-mcp-config, so this is the only way
 * a server added outside the harness reaches them.
 */
function configuredMcpServers(
  config: Config,
  tier: "operator" | "contact",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, srv] of Object.entries(config.mcp_servers ?? {})) {
    // `acct-` names are the servers people connect for themselves; a shared
    // server under one would be replaced in that person's turns by theirs.
    if (RESERVED_SERVER_NAMES.has(name) || name.startsWith(SERVER_PREFIX)) {
      log.warn("mcp-config", "configured MCP server skipped: the name is reserved", { name });
      continue;
    }
    if (!srv.tiers.includes(tier)) continue;
    out[name] =
      srv.type === "stdio"
        ? {
            command: srv.command,
            args: srv.args,
            ...(Object.keys(srv.env).length > 0 ? { env: srv.env } : {}),
          }
        : {
            type: srv.type,
            url: srv.url,
            ...(Object.keys(srv.headers).length > 0 ? { headers: srv.headers } : {}),
          };
  }
  return out;
}

/** These files can carry bearer tokens ([mcp_servers] headers), so only this
 *  user may read them. Whole or not at all: they are written again for every
 *  turn, while another CLI may be starting and reading one. */
function writePrivate(path: string, servers: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeJsonState(path, { mcpServers: servers }, { mode: 0o600 });
}

/** The file a helper loads: the one its conversation's tier has. Until
 *  2026-12-30 every helper was given the operator's. */
export function helperMcpConfig(dataDir: string, tier: SessionTier): string {
  const file =
    tier === "operator" ? "mcp.json" : tier === "contact" ? "mcp-contact.json" : "mcp-guest.json";
  return join(dataDir, "run", file);
}

/**
 * The loadout for a non-guest session: the session's tier, then whether
 * this turn looks like it needs a browser. Both the Claude
 * and the Codex runners choose through here, so the tier split can't hold on
 * one backend and leak on the other. Guests are chosen by the caller: each
 * backend spells "nothing but the harness" its own way.
 */
export function pickMcpConfig(
  paths: McpConfigPaths,
  opts: { tier: SessionTier; browser: boolean },
): string {
  if (opts.tier === "contact") return opts.browser ? paths.contactWithBrowser : paths.contact;
  return opts.browser ? paths.withBrowser : paths.default;
}

/**
 * The loadout for one non-guest conversation: the tier's file, and beside it
 * the servers this person connected for themselves (src/connections/), when
 * there are any. Those are in no shared file: a personal connection is one
 * person's login, and only the turns of the conversation it was made in may
 * load it. `connections` goes in the warm worker's rebind key, so the turn
 * after a sign-in starts a worker that has the new server.
 *
 * A conversation with no connections gets the shared file itself, so nothing
 * changes for it. A store that cannot be read does the same: a connection
 * must never be why a turn fails to start.
 */
export function sessionMcpConfig(
  config: Config,
  paths: McpConfigPaths,
  given: { tier: SessionTier; browser: boolean; sessionKey: string },
): { path: string; connections: string } {
  // A login is the person's, in every thread of theirs.
  const opts = { ...given, sessionKey: conversationKey(given.sessionKey) };
  const base = pickMcpConfig(paths, opts);
  if (!mayConnect(config, opts.tier, opts.sessionKey)) return { path: base, connections: "" };
  try {
    const dataDir = resolve(config.paths.data_dir);
    const { servers, fingerprint } = sessionServers(sharedStore(dataDir), opts.sessionKey, {
      dataDir,
      bun: findBin("bun") ?? "bun",
      allowPrivate: allowsPrivateHosts(config),
      clientName: appNameOf(config),
      keyed: config.connections?.keyed ?? {},
    });
    if (!fingerprint) return { path: base, connections: "" };
    const shared = JSON.parse(readFileSync(base, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    const tag = createHash("sha256").update(opts.sessionKey).digest("hex").slice(0, 16);
    const path = join(dataDir, "run", `mcp-session-${tag}${opts.browser ? "-browser" : ""}.json`);
    writePrivate(path, { ...shared.mcpServers, ...servers });
    return { path, connections: fingerprint };
  } catch (err) {
    log.warn("mcp-config", "personal connections left out of this turn", {
      session: opts.sessionKey,
      error: (err as Error).message,
    });
    return { path: base, connections: "" };
  }
}

export function ensureMcpConfig(config: Config): McpConfigPaths {
  const defaultPath = join(config.paths.data_dir, "run", "mcp.json");
  const browserPath = join(config.paths.data_dir, "run", "mcp-browser.json");
  const contactPath = join(config.paths.data_dir, "run", "mcp-contact.json");
  const contactBrowserPath = join(config.paths.data_dir, "run", "mcp-contact-browser.json");
  const guestPath = join(config.paths.data_dir, "run", "mcp-guest.json");

  const harnessOnly: Record<string, unknown> = {
    "edmund-harness": {
      // Codex launches MCP servers without a login shell and may normalize
      // PATH. Resolve Bun now so both CLIs start the exact same server.
      command: findBin("bun") ?? "bun",
      args: [SERVER_PATH],
    },
  };
  writePrivate(guestPath, harnessOnly);

  const coreServers: Record<string, unknown> = { ...harnessOnly };
  const radarOmegaServer = radarOmegaMcpServer(config);
  if (radarOmegaServer) {
    coreServers.radaromega = radarOmegaServer;
  }
  // Screen control. The server serves tools to operator sessions only, and
  // guests never get this file. It is not called "computer-use": Claude Code
  // reserves that name for its built-in server and silently drops a
  // configured server that uses it.
  if (config.computer_use?.enabled) {
    coreServers.computer = { command: findBin("bun") ?? "bun", args: [COMPUTER_USE_PATH] };
  }

  const operatorExtras = configuredMcpServers(config, "operator");
  const contactExtras = configuredMcpServers(config, "contact");
  writePrivate(defaultPath, { ...coreServers, ...operatorExtras });
  writePrivate(contactPath, { ...coreServers, ...contactExtras });

  // Browser control — Chrome DevTools MCP. Uses installed Google Chrome via
  // --channel stable; profile persists at ~/.cache/chrome-devtools-mcp/
  // chrome-profile so logins survive across sessions. No macOS perms needed.
  const chromeDevtoolsBin = findBin("chrome-devtools-mcp");
  const browserServers: Record<string, unknown> = { ...coreServers };
  if (chromeDevtoolsBin) {
    browserServers["chrome-devtools"] = {
      command: chromeDevtoolsBin,
      // Without the last one it keeps a second process running only to send
      // usage statistics to Google: 175 MB beside every browser worker.
      args: ["--channel", "stable", "--no-usage-statistics"],
    };
  } else {
    log.warn(
      "mcp-config",
      "chrome-devtools-mcp not found — install with npm i -g chrome-devtools-mcp",
    );
  }

  writePrivate(browserPath, { ...browserServers, ...operatorExtras });
  writePrivate(contactBrowserPath, { ...browserServers, ...contactExtras });
  return {
    default: defaultPath,
    withBrowser: browserPath,
    contact: contactPath,
    contactWithBrowser: contactBrowserPath,
    guest: guestPath,
  };
}

/**
 * Conservative heuristic: does this envelope text look like the model is
 * likely to want a browser? Hits trigger the heavier mcp config (and a
 * separate worker bind), so we'd rather err on the side of false-negatives
 * (the model can decline; user can rephrase) than load Chrome on every turn.
 *
 * Triggers on:
 *   - http(s):// URL anywhere in the envelope (the model often follows links)
 *   - keywords that strongly signal browser intent: screenshot, navigate,
 *     scrape, browse, open … in chrome, take a snapshot of …
 */
const BROWSER_KEYWORDS =
  /\b(screenshot|navigate to|browse|scrape|click on|take a snapshot|fill the form|chrome|devtools|page source|render the page)\b/i;
const URL_RE = /https?:\/\/[^\s<>"']{6,}/i;

export function envelopeNeedsBrowser(envelope: string): boolean {
  if (URL_RE.test(envelope)) return true;
  if (BROWSER_KEYWORDS.test(envelope)) return true;
  return false;
}

/**
 * Resolve an executable by name across the locations that survive the
 * LaunchAgent's minimal PATH. The LaunchAgent plist adds /opt/homebrew and
 * /usr/local but not ~/.nvm/..., so npm-global bins (chrome-devtools-mcp,
 * peekaboo-mcp) live outside its PATH and must be referenced absolutely.
 */
export function findBin(name: string): string | null {
  return findBins(name)[0] ?? null;
}

/**
 * Return every installed executable candidate in deterministic discovery
 * order. Most callers want `findBin`; provider runners can use the full list
 * when multiple global package managers have installed different versions.
 */
export function findBins(name: string): string[] {
  const home = homedir();
  const candidates = [
    ...(process.env.PATH ?? "")
      .split(":")
      .filter(Boolean)
      .map((dir) => join(dir, name)),
    ...nvmNodeBins(home, name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `${home}/.local/bin/${name}`,
  ];
  return [...new Set(candidates)].filter((p) => existsSync(p));
}

/**
 * `bin/<name>` under every installed nvm node version (empty when nvm isn't
 * present). npm-global CLIs like chrome-devtools-mcp / peekaboo-mcp install
 * into the active node's bin — which the LaunchAgent PATH doesn't include — so
 * we probe nvm's version dirs directly instead of pinning one node version
 * (the old hardcoded v24.13.0 broke the moment node was upgraded).
 */
function nvmNodeBins(home: string, name: string): string[] {
  try {
    const base = `${home}/.nvm/versions/node`;
    return readdirSync(base)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => `${base}/${v}/bin/${name}`);
  } catch {
    return [];
  }
}

function radarOmegaMcpServer(config: Config): Record<string, unknown> | null {
  if (!intSettings.radaromega(config).enabled) return null;

  const packagePath = resolve(intSettings.radaromega(config).package_path);
  const serverPath = join(packagePath, "dist", "index.js");
  if (!existsSync(serverPath)) {
    log.warn("mcp-config", "RadarOmega MCP server not found", {
      path: serverPath,
    });
    return null;
  }

  const nodeBin = findBin("node") ?? "node";
  return {
    command: nodeBin,
    args: [serverPath],
    env: {
      CDP_PORT: String(intSettings.radaromega(config).cdp_port),
    },
  };
}

export function toolEnv(
  config: Config,
  sessionKey: string,
  sandboxPath: string,
  /**
   * Guest-access tier of this session's sender, or null for the full
   * operator loadout. Read by the MCP server (src/mcp/server.ts), which
   * simply does not register the excluded tools for guest tiers —
   * structural, not prompt-forbidden.
   */
  guestTier: "keyed-guest" | "vouched" | null = null,
): Record<string, string> {
  const access = hostAccess(config);
  const tier = tierForSessionKey(config, sessionKey, guestTier);
  return {
    ...directClaudeEnv({}, access),
    // Both of these are sized as a FRACTION of the model's context window,
    // so `[1m]` switched them off without a word: the tool-schema deferral
    // budget went to 100k (the whole loadout fits, nothing defers) and
    // auto-compact stopped firing until sessions were already past 400k.
    // Pinning them in absolute terms keeps the 1M window available for the
    // rare turn that needs it while restoring the deferral this file's
    // header assumes and capping the routine turn's re-read. The second is
    // worked out from the harness's own threshold, which has to come first.
    ENABLE_TOOL_SEARCH: "auto:1",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(
      cliCompactWindow(config.claude.auto_compact?.threshold_tokens),
    ),
    // After each compaction the CLI drops the transcript's history from before
    // it (the file only, never the conversation: a resume restores the same
    // context). The operator's DM transcript had reached 1.3 GB, of which 4 MB
    // was live, and every cold spawn re-read all of it: 1.6-2.2 s from the
    // internal disk with the file cached, measured 2026-10-29, more from the
    // USB disk cold. Trimmed, the same resume loaded in 0.4 s. Read from the
    // launch environment only, so it lives here, not in --settings.
    CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: "1",
    EDMUND_CONFIG_PATH: resolve("./config.toml"),
    EDMUND_SESSION_KEY: conversationKey(sessionKey),
    // Always set, so that nothing inherits a task from the process around it.
    EDMUND_TASK: taskOf(sessionKey) ?? "",
    // Always set, so a tool process never has to guess. Guests keep their
    // tier names; everyone else is "operator" or "contact" per [security].
    EDMUND_SESSION_TIER: tier,
    EDMUND_HOST_ACCESS: access,
    // Detached agents (spawned from the MCP server, which inherits this
    // env) read their model from here — see scripts/agent-runner.ts.
    EDMUND_AGENT_MODEL: config.claude.agent_model,
    // How many run at once (agents/capacity.ts).
    EDMUND_AGENT_MAX_RUNNING: String(config.claude.agent_max_running),
    // Sub-agents load the same Claude Code plugins as the worker that
    // spawned them (scripts/agent-runner.ts applies the host-access gate).
    EDMUND_PLUGIN_DIRS: JSON.stringify(config.claude.plugin_dirs ?? []),
    EDMUND_AGENT_EFFORT: config.claude.agent_effort ?? config.claude.effort,
    ...(config.codex?.context_window_tokens
      ? { EDMUND_CODEX_CONTEXT_WINDOW_TOKENS: String(config.codex?.context_window_tokens) }
      : {}),
    EDMUND_OPENAI_KEY: config.keys.openai,
    EDMUND_GEMINI_KEY: config.keys.gemini,
    EDMUND_ELEVENLABS_KEY: config.keys.elevenlabs,
    // instant-share: global tunnel/auth state lives in data/, but the actual
    // artifact (HTML) is built inside the per-session sandbox so everything
    // produced for this conversation stays scoped to it.
    INSTANT_SHARE_CONFIG_DIR: resolve(config.paths.data_dir, "instant-share"),
    INSTANT_SHARE_ARTIFACT_DIR: sandboxPath,
    // Admin password for the share server's /admin panel. Blank disables login.
    INSTANT_SHARE_ADMIN_PASSWORD: config.instant_share?.admin_password ?? "",
    EDMUND_SANDBOX_PATH: sandboxPath,
    EDMUND_DATA_DIR: resolve(config.paths.data_dir),
    EDMUND_LOGS_DIR: resolve(config.paths.logs_dir),
  };
}
