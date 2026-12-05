/**
 * Deploys the watch outside the Mac (`worker.ts`) to Cloudflare and points
 * the daemon at it.
 *
 *   bun scripts/heartbeat-watch/deploy.ts      (from the checkout's root)
 *
 * Reads `[cloudflare]` (an account token that can edit Workers), the Twilio
 * credentials from the environment (`.env`), `[alerts].operator_handle` (the
 * number texted) and `[sms]` (the sender). The Worker gets them as secrets;
 * nothing is printed. A first run makes a shared secret and appends a
 * `[heartbeat]` section to config.toml; a later run reuses it. Ends by
 * sending one beat and reading it back, and by asking Twilio, through the
 * Worker, whether the credentials are accepted. No text is sent.
 *
 * The daemon starts beating at its next start.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cloudflareConfig } from "../../integrations/cloudflare-browser/config.ts";
import { loadConfig } from "../../src/config/config.ts";
import { resolveTwilioCreds } from "../../src/sms/creds.ts";

const NAME = "heartbeat-watch";
const SILENT_MINUTES = 15;
const API = "https://api.cloudflare.com/client/v4";
const ROOT = join(import.meta.dir, "..", "..");

function fail(message: string): never {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

const config = loadConfig();
const cf = cloudflareConfig(config);
if (!cf.account_id || !cf.api_token) fail("[cloudflare] account_id and api_token are needed");
const to = config.alerts.operator_handle.trim();
if (!/^\+\d{8,15}$/.test(to)) fail("[alerts] operator_handle must be a phone number to text");
if (!config.sms.messaging_service_sid && !config.sms.from)
  fail("[sms] needs from or messaging_service_sid");
const twilio = await resolveTwilioCreds();
if (!twilio) fail("no Twilio credentials in the environment (.env)");

async function cfRequest(method: string, path: string, body?: string | FormData, json = true) {
  const res = await fetch(`${API}/accounts/${cf.account_id}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cf.api_token}`,
      ...(json && body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });
  const out = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: unknown;
    errors?: { message: string }[];
  };
  return {
    status: res.status,
    ok: res.ok && out.success !== false,
    result: out.result,
    errors: out.errors,
  };
}

const existing = await cfRequest("GET", `/workers/scripts/${NAME}/settings`);
const isNew = existing.status === 404;

const secret = config.heartbeat.secret || randomBytes(32).toString("hex");
const source = readFileSync(join(import.meta.dir, "worker.ts"), "utf8");
const code = new Bun.Transpiler({ loader: "ts", target: "browser" }).transformSync(source);

const secretBinding = (name: string, text: string) => ({ type: "secret_text", name, text });
const metadata = {
  main_module: "worker.js",
  compatibility_date: "2026-11-01",
  bindings: [
    { type: "durable_object_namespace", name: "WATCH", class_name: "Watch" },
    secretBinding("BEAT_SECRET", secret),
    secretBinding("TWILIO_ACCOUNT_SID", twilio.creds.accountSid),
    secretBinding("TWILIO_KEY_SID", twilio.creds.keySid),
    secretBinding("TWILIO_KEY_SECRET", twilio.creds.keySecret),
    secretBinding("SMS_TO", to),
    config.sms.messaging_service_sid
      ? secretBinding("MESSAGING_SERVICE_SID", config.sms.messaging_service_sid)
      : secretBinding("SMS_FROM", config.sms.from ?? ""),
    { type: "plain_text", name: "NAME", text: config.identity.names[0] ?? "The assistant" },
    { type: "plain_text", name: "SILENT_MINUTES", text: String(SILENT_MINUTES) },
  ],
  ...(isNew ? { migrations: { new_tag: "v1", new_sqlite_classes: ["Watch"] } } : {}),
};
const form = new FormData();
form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
const upload = await cfRequest("PUT", `/workers/scripts/${NAME}`, form, false);
if (!upload.ok) fail(`upload refused (${upload.status}): ${JSON.stringify(upload.errors)}`);
console.log(`deploy: ${isNew ? "created" : "updated"} the Worker ${NAME}`);

const route = await cfRequest(
  "POST",
  `/workers/scripts/${NAME}/subdomain`,
  JSON.stringify({ enabled: true, previews_enabled: false }),
);
if (!route.ok) fail(`workers.dev route refused (${route.status}): ${JSON.stringify(route.errors)}`);
const sub = await cfRequest("GET", "/workers/subdomain");
const subdomain = (sub.result as { subdomain?: string } | undefined)?.subdomain;
if (!subdomain) fail("the account has no workers.dev subdomain");
const url = `https://${NAME}.${subdomain}.workers.dev`;

// The config: appended once, never rewritten.
const configPath = join(ROOT, "config.toml");
const configText = readFileSync(configPath, "utf8");
if (!/^\[heartbeat\]/m.test(configText)) {
  appendFileSync(
    configPath,
    `\n# The watch outside this Mac (scripts/heartbeat-watch/deploy.ts).\n[heartbeat]\nurl = "${url}"\nsecret = "${secret}"\nevery_minutes = 5\n`,
  );
  console.log("deploy: added [heartbeat] to config.toml");
} else if (config.heartbeat.url !== url || config.heartbeat.secret !== secret) {
  fail(`[heartbeat] in config.toml does not match: set url = "${url}" by hand`);
}

// Read back what was deployed. A new workers.dev route takes a few seconds.
const auth = { Authorization: `Bearer ${secret}` };
let beat = 0;
for (let i = 0; i < 20 && beat !== 204; i++) {
  if (i > 0) await Bun.sleep(3_000);
  beat = (await fetch(`${url}/beat`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ pid: 0 }),
  })
    .then((r) => r.status)
    .catch(() => 0)) as number;
}
if (beat !== 204) fail(`the Worker did not take a beat (last answer ${beat})`);
const status = (await (await fetch(`${url}/status`, { headers: auth })).json()) as {
  beat: { atMs: number } | null;
};
const check = (await (await fetch(`${url}/check`, { headers: auth })).json()) as {
  ok: boolean;
  status: number;
};
const unauth = (await fetch(`${url}/status`)).status;
console.log(
  `deploy: beat stored ${status.beat ? `${Date.now() - status.beat.atMs} ms ago` : "NOT stored"}; ` +
    `Twilio ${check.ok ? "accepts" : `refuses (${check.status})`} the credentials; ` +
    `without the secret: ${unauth}`,
);
if (!status.beat || !check.ok || unauth !== 404) process.exit(1);
