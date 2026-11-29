/**
 * Restarts the daemon and waits to see it come back (util/daemon-restart.ts).
 *
 * Started by the daemon, in a session of its own, once the daemon is quiet
 * and the next start has been checked. It is the one process that is running
 * for the whole of a restart, so it is the one that can say a restart failed:
 * the daemon cannot report that it did not start.
 *
 *   restart-supervisor.ts --data-dir <dir> --logs-dir <dir> --old-pid <pid>
 *
 * A test names another job and another `launchctl` (`--label`, `--launchctl`)
 * and shorter waits; nothing else passes them.
 *
 * When the daemon is ready again, it exits; the daemon tells whoever asked.
 * When it is not, it writes why into the request, texts the operator by SMS
 * (the one way to reach them that needs neither the daemon nor Messages),
 * and keeps waiting, to say so when it does come back.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { sendSms } from "../src/sms/client.ts";
import { resolveTwilioCreds } from "../src/sms/creds.ts";
import {
  DAEMON_LABEL,
  errLogSize,
  lastStartError,
  launchdState,
  readRestartRequest,
  waitForDaemon,
  writeRestartRequest,
} from "../src/util/daemon-restart.ts";

function argument(name: string, otherwise?: string): string {
  const at = process.argv.indexOf(`--${name}`);
  const value = (at >= 0 ? process.argv[at + 1] : undefined) ?? otherwise;
  if (value === undefined) {
    console.error(`restart-supervisor: --${name} is required`);
    process.exit(64);
  }
  return value;
}

const dataDir = argument("data-dir");
const logsDir = argument("logs-dir");
const oldPid = Number.parseInt(argument("old-pid"), 10);
const label = argument("label", DAEMON_LABEL);
const launchctl = argument("launchctl", "launchctl");
/** A start takes well under a minute; past this it is not coming. */
const READY_TIMEOUT_MS = Number(argument("ready-timeout-ms", "180000"));
/** How long to go on waiting after saying it failed. */
const WATCH_MS = Number(argument("watch-ms", String(30 * 60_000)));
const POLL_MS = Number(argument("poll-ms", "1000"));
const jobState = () => launchdState(label, launchctl);
const logPath = join(logsDir, "services", "restart.log");

function note(line: string): void {
  try {
    mkdirSync(join(logsDir, "services"), { recursive: true, mode: 0o700 });
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {}
}

/** Text the operator, or say why that could not be done. */
async function textOperator(body: string): Promise<boolean> {
  try {
    const config = loadConfig();
    const to = config.alerts.operator_handle.trim();
    const who = config.identity.names[0] ?? "The assistant";
    if (!config.sms.enabled || !/^\+\d{8,15}$/.test(to)) {
      note(`operator not texted: SMS is off, or the operator's handle is not a phone number`);
      return false;
    }
    const twilio = await resolveTwilioCreds();
    if (!twilio) {
      note("operator not texted: no Twilio credentials in this environment");
      return false;
    }
    const sent = await sendSms({
      creds: twilio.creds,
      to,
      body: body.replaceAll("{who}", who),
      ...(config.sms.messaging_service_sid
        ? { messagingServiceSid: config.sms.messaging_service_sid }
        : { from: config.sms.from }),
    });
    note(sent.ok ? "operator texted" : `operator not texted: ${sent.error}`);
    return sent.ok;
  } catch (err) {
    note(`operator not texted: ${(err as Error).message}`);
    return false;
  }
}

const request = readRestartRequest(dataDir);
const reason = request?.reason ?? "no reason recorded";
const startedAt = Date.now();
const errLog = join(logsDir, "services", "launchd.err.log");
const errLogBefore = errLogSize(errLog);
note(`restarting the daemon (pid ${oldPid}): ${reason}`);

const kick = Bun.spawnSync(
  [launchctl, "kickstart", "-k", `gui/${process.getuid?.() ?? 0}/${label}`],
  { stdout: "pipe", stderr: "pipe" },
);
if (kick.exitCode !== 0) {
  const said = `${kick.stdout.toString()} ${kick.stderr.toString()}`.trim().slice(0, 300);
  note(`launchctl kickstart failed (exit ${kick.exitCode}): ${said}`);
  // The daemon was not touched. It notices that it is still the same process
  // and tells the asker; there is nobody to text about a daemon that is up.
  process.exit(1);
}

const first = await waitForDaemon(dataDir, {
  notPid: oldPid,
  afterMs: startedAt,
  timeoutMs: READY_TIMEOUT_MS,
  pollMs: POLL_MS,
  giveUpAfterStarts: 2,
  state: jobState,
});
if (first.ok) {
  note(`ready again as pid ${first.ready.pid} after ${Math.round(first.ms / 1000)} s`);
  process.exit(0);
}

const error =
  lastStartError(errLog, errLogBefore) ?? `${first.why}, and launchd kept nothing it said`;
note(
  `NOT ready after ${Math.round(first.ms / 1000)} s (${first.why}, ${first.exits} exit(s)): ${error}`,
);
const operatorTold = await textOperator(
  `{who}: the daemon did not come back after a restart that was asked for (${reason.slice(0, 80)}). The failed start said: ${error.slice(0, 220)}. Nobody is being answered. launchd retries every 30 s; another text follows when it is up.`,
);
const current = readRestartRequest(dataDir);
if (current && current.id === request?.id) {
  writeRestartRequest(dataDir, {
    ...current,
    failure: { atMs: Date.now(), error, operatorTold },
  });
}

const later = await waitForDaemon(dataDir, {
  notPid: oldPid,
  afterMs: startedAt,
  timeoutMs: WATCH_MS,
  pollMs: Math.max(POLL_MS, Math.min(5_000, WATCH_MS / 10)),
  state: jobState,
});
if (later.ok) {
  const down = Math.round((Date.now() - startedAt) / 60_000);
  note(`ready again as pid ${later.ready.pid}, ${down} min after the restart began`);
  if (operatorTold) {
    await textOperator(`{who}: the daemon is up again, ${down} min after the restart began.`);
  }
  process.exit(0);
}
note(`still not ready ${Math.round(WATCH_MS / 60_000)} min later; giving up the watch`);
if (operatorTold) {
  await textOperator(
    `{who}: the daemon is still down ${Math.round(WATCH_MS / 60_000)} min after the restart, and this watch has ended. logs/services/launchd.err.log has what each start says.`,
  );
}
process.exit(2);
