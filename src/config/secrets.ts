/**
 * Which config values are never shown. The dashboard and `edmund config show`
 * both ask here.
 *
 * The rule is structural: any key whose name looks like a credential, at any
 * depth, and every value inside a table that exists to hold credentials. The
 * dashboard once kept a list of five names and the CLI a list of four, and
 * each missed every secret added after it was written.
 */
const SECRET_KEY_RE =
  /(^|_)(key|token|secret|password|passwd|pin_hash|authorization|api_key|access_code)($|_)/i;
const SECRET_TABLES = new Set(["keys", "mcp_headers", "headers"]);
/** Names the regex would catch that are identifiers, not credentials. */
const NOT_SECRET = new Set([
  "session_key",
  "config_key",
  "key_env",
  "key_help",
  "index_db",
  "installed_db",
  "consent_db",
]);

export function isSecretKey(name: string): boolean {
  return !NOT_SECRET.has(name) && SECRET_KEY_RE.test(name);
}

/** A copy of `value` with every secret string replaced by its mask. */
export function maskSecrets(value: unknown, keyName = "", inSecretTable = false): unknown {
  if (Array.isArray(value)) return value.map((v) => maskSecrets(v, keyName, inSecretTable));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskSecrets(v, k, inSecretTable || SECRET_TABLES.has(k));
    }
    return out;
  }
  if (typeof value !== "string" || !value) return value;
  // A hash has no tail that would help anybody recognise it.
  if (keyName === "pin_hash") return "•••";
  return inSecretTable || isSecretKey(keyName) ? `•••${value.slice(-4)}` : value;
}
