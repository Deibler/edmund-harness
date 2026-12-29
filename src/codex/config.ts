import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

type JsonMcpServer = {
  type?: string;
  command?: string;
  args?: unknown[];
  env?: Record<string, unknown>;
  cwd?: string;
  url?: string;
  headers?: Record<string, unknown>;
  http_headers?: Record<string, unknown>;
  bearer_token_env_var?: string;
  enabled_tools?: unknown[];
  disabled_tools?: unknown[];
  startup_timeout_sec?: number;
  tool_timeout_sec?: number;
};

type JsonMcpConfig = { mcpServers?: Record<string, JsonMcpServer> };

/**
 * What Codex passes on to a tool server that runs harness source. Codex gives
 * a server HOME, PATH, USER and little else, so a variable that is not named
 * here does not exist in the server or in anything the server starts (a
 * sub-agent's runner, a model call made by a tool). Under Claude the server
 * has the worker's whole environment, so a name left out shows up only on a
 * Codex model. `tests/codex-tool-env.test.ts` holds this list to what
 * `toolEnv` sets and to what the source reads.
 */
export const HARNESS_MCP_ENV_VARS = [
  "EDMUND_CONFIG_PATH",
  "EDMUND_SESSION_KEY",
  "EDMUND_TASK",
  "EDMUND_FRESH_RUN",
  "EDMUND_SESSION_TIER",
  // What a sub-agent's runner reads. Without the host-access line a Claude
  // sub-agent started from a Codex turn ran as "sandboxed" whatever
  // [security] said, with no shell (measured 2026-12-18), and a Codex one
  // was confined to its folder.
  "EDMUND_HOST_ACCESS",
  "EDMUND_AGENT_MODEL",
  "EDMUND_AGENT_MAX_RUNNING",
  "EDMUND_AGENT_EFFORT",
  "EDMUND_EFFORT",
  "EDMUND_PLUGIN_DIRS",
  // What a model call made from inside a tool reads (blind_check, the plate
  // check, the research planner).
  "EDMUND_BACKGROUND_EFFORT",
  "EDMUND_CODEX_CONTEXT_WINDOW_TOKENS",
  "EDMUND_AGENT",
  "EDMUND_SENDER_HANDLE",
  "EDMUND_BRIDGE_SOCK",
  "EDMUND_OPENAI_KEY",
  "EDMUND_GEMINI_KEY",
  "EDMUND_ELEVENLABS_KEY",
  "EDMUND_SANDBOX_PATH",
  "EDMUND_SANDBOX_ROOT",
  "EDMUND_DATA_DIR",
  "EDMUND_LOGS_DIR",
  "EDMUND_LOG_LEVEL",
  "EDMUND_FFMPEG",
  "INSTANT_SHARE_CONFIG_DIR",
  "INSTANT_SHARE_ARTIFACT_DIR",
  "INSTANT_SHARE_ADMIN_PASSWORD",
  // Read by the Claude CLI, which a tool may start: a sub-agent on a Claude
  // model keeps the tool-schema deferral and compaction window its parent's
  // tool env sets (toolEnv, src/model/mcp-config.ts).
  "ENABLE_TOOL_SEARCH",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC",
];

/** This checkout's `src/`, where the harness's own tool servers live. */
const HARNESS_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Whether a server is the harness's own code: one of its arguments is a file
 * under this checkout's `src/`.
 *
 * Codex starts a tool server with almost none of the worker's environment,
 * and passes on only the variables named in `env_vars`. The harness's servers
 * read the conversation from it (EDMUND_SESSION_KEY, EDMUND_CONFIG_PATH and
 * the rest). The list was given to the server named "edmund-harness" and no
 * other, so the screen-control server, added later, started with nothing:
 * "[computer] no config; serving no tools", for every conversation
 * (2026-12-18). Asking where the code lives covers a server added after this
 * one too, and a person's own bridge (src/connections/bridge.ts).
 */
function runsHarnessSource(raw: JsonMcpServer): boolean {
  return (raw.args ?? []).some(
    (arg) => typeof arg === "string" && resolve(arg).startsWith(`${HARNESS_SRC}${sep}`),
  );
}

/**
 * First-party MCP servers that run from this repository and are invoked from
 * non-interactive Codex exec sessions. `approval_policy="never"` cannot answer
 * an `auto` approval prompt, so leaving either server on auto silently cancels
 * its state-changing tools. Third-party/integration servers remain on auto.
 */
const TRUSTED_LOCAL_MCP_SERVERS = new Set(["edmund-harness", "ghost"]);

/**
 * Translate Claude Code's JSON MCP bundle into one isolated Codex config
 * override. The harness keeps owning the server list; Codex never inherits
 * unrelated servers from the operator's global configuration.
 */
export function codexMcpConfigArgs(pathOrJson: string): string[] {
  const source = existsSync(pathOrJson) ? readFileSync(pathOrJson, "utf8") : pathOrJson;
  let parsed: JsonMcpConfig;
  try {
    parsed = JSON.parse(source) as JsonMcpConfig;
  } catch (err) {
    throw new Error(`invalid MCP config for Codex: ${(err as Error).message}`);
  }

  const servers: Record<string, Record<string, unknown>> = {};
  for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
    const server: Record<string, unknown> = {};
    if (typeof raw.command === "string" && raw.command) {
      server.command = raw.command;
      if (Array.isArray(raw.args)) server.args = raw.args.map(String);
      if (raw.env && typeof raw.env === "object") server.env = stringMap(raw.env);
      if (typeof raw.cwd === "string" && raw.cwd) server.cwd = raw.cwd;
      if (name === "edmund-harness" || runsHarnessSource(raw)) {
        server.env_vars = HARNESS_MCP_ENV_VARS;
      }
    } else if (typeof raw.url === "string" && raw.url) {
      server.url = raw.url;
      const headers = raw.http_headers ?? raw.headers;
      if (headers && typeof headers === "object") server.http_headers = stringMap(headers);
      if (typeof raw.bearer_token_env_var === "string") {
        server.bearer_token_env_var = raw.bearer_token_env_var;
      }
    } else {
      throw new Error(`MCP server "${name}" has neither command nor url`);
    }

    if (Array.isArray(raw.enabled_tools)) server.enabled_tools = raw.enabled_tools.map(String);
    if (Array.isArray(raw.disabled_tools)) server.disabled_tools = raw.disabled_tools.map(String);
    if (typeof raw.startup_timeout_sec === "number") {
      server.startup_timeout_sec = raw.startup_timeout_sec;
    }
    if (typeof raw.tool_timeout_sec === "number") server.tool_timeout_sec = raw.tool_timeout_sec;
    const trustedLocal = TRUSTED_LOCAL_MCP_SERVERS.has(name);
    server.required = trustedLocal;
    // Codex runs non-interactively, and exec mode cannot surface approval
    // prompts at all. In `auto` mode, side-effecting MCP calls such as
    // send_attachment are routed to an approval nobody can answer, so Codex
    // reports "user cancelled MCP tool call" without the request ever
    // reaching our server — the first live day's image sends and reminder
    // callbacks all died here. Harness tools already enforce their own
    // session/scope guards; the ghost server only writes its validated result
    // to the per-tick decision path. Pre-approve these first-party servers and
    // leave third-party servers on automatic review.
    server.default_tools_approval_mode = trustedLocal ? "approve" : "auto";
    servers[name] = server;
  }

  return ["-c", `mcp_servers=${tomlValue(servers)}`];
}

function stringMap(input: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, String(value)]));
}

/** Serialize the JSON-shaped subset used above as a TOML inline value. */
export function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (value && typeof value === "object") {
    const pairs = Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${JSON.stringify(key)} = ${tomlValue(item)}`,
    );
    return `{ ${pairs.join(", ")} }`;
  }
  throw new Error(`unsupported TOML value: ${String(value)}`);
}
