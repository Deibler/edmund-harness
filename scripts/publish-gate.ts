#!/usr/bin/env bun
/**
 * The publish gate, as the share script calls it (src/security/watch/gate.ts).
 *
 *   publish-gate.ts check <folder> --expire <minutes>
 *       Exit 0 when the folder may be published for that long. Otherwise
 *       prints why, one reason a line, and exits 1.
 *   publish-gate.ts register --port <n> --artifact <id> --path <folder> --expire <minutes>
 *       Write the door down, so the watch knows a tunnel to that port is one
 *       it let through. Run before the tunnel is started.
 *   publish-gate.ts verify <public url>
 *       Fetch the link with no key. It must be refused; exit 1 if it is not.
 *
 * It reads the same config and data folder as the daemon (EDMUND_CONFIG_PATH,
 * EDMUND_DATA_DIR, as every worker's environment has them).
 */
import { resolve } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { readWatchAddress } from "../src/security/watch/address.ts";
import { loadSecrets } from "../src/security/watch/canary.ts";
import { expiryProblem, registerDoor, scanFolder } from "../src/security/watch/gate.ts";
import { askWatch } from "../src/watch/server.ts";

const REPO = resolve(import.meta.dir, "..");
const [command, ...rest] = process.argv.slice(2);

function flag(name: string): string | undefined {
  const at = rest.indexOf(`--${name}`);
  return at >= 0 ? rest[at + 1] : undefined;
}
const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));

const config = loadConfig(process.env.EDMUND_CONFIG_PATH ?? resolve(REPO, "config.toml"));
const dataDir = resolve(process.env.EDMUND_DATA_DIR ?? config.paths.data_dir);

if (config.watch.mode === "off") process.exit(0);
const enforcing = config.watch.mode === "enforce";

/**
 * The watch is only observing, so what the gate found was published anyway:
 * have the running watch text the operator. True when it took the report.
 */
async function tellOperator(where: string, what: string): Promise<boolean> {
  const told = (await askWatch(
    readWatchAddress(dataDir),
    "let-through",
    { where, what },
    10_000,
  )) as { ok?: boolean } | null;
  return told?.ok === true;
}

if (command === "check") {
  const folder = resolve(positional[0] ?? "");
  const minutes = Number(flag("expire") ?? Number.NaN);
  const problems: string[] = [];
  const expiry = expiryProblem(minutes, config.watch.max_share_days, folder, dataDir);
  if (expiry) {
    problems.push(expiry);
    // Longer needs the operator's yes: the running watch texts them the
    // question, and their OK is what lets this folder through next time.
    const asked = (await askWatch(
      readWatchAddress(dataDir),
      "long-share",
      { folder, minutes },
      10_000,
    )) as {
      ok?: boolean;
      id?: string;
    } | null;
    if (asked?.ok && asked.id) {
      problems.push(
        enforcing
          ? `the operator has been asked (incident ${asked.id}); share again once they answer OK`
          : `the operator has been told (incident ${asked.id})`,
      );
    }
  }
  const unfit = scanFolder(folder, loadSecrets(config, dataDir, REPO)).map(
    (p) => `${p.file} ${p.why}`,
  );
  problems.push(...unfit);
  if (problems.length === 0) process.exit(0);
  console.error(enforcing ? "Not published. The publish gate found:" : "The publish gate found:");
  for (const p of problems.slice(0, 20)) console.error(`  - ${p}`);
  if (problems.length > 20) console.error(`  - and ${problems.length - 20} more`);
  if (enforcing) {
    console.error("Fix these and share again. Nothing was started.");
    process.exit(1);
  }
  // Observing only: it goes up as it is, and the operator hears what went up with it.
  const told =
    unfit.length > 0 &&
    (await tellOperator(
      `the publish gate, for ${folder.split("/").slice(-2).join("/")}`,
      `a share went up with what the publish gate would have refused: ${unfit.slice(0, 3).join("; ")}${unfit.length > 3 ? `; and ${unfit.length - 3} more` : ""}`,
    ));
  console.error(
    `The security watch is only observing, so this is published as it is${told ? ", and the operator has been told" : ""}. Take out what should not be public.`,
  );
  process.exit(0);
}

if (command === "register") {
  const minutes = Number(flag("expire") ?? 0);
  const now = Date.now();
  registerDoor(dataDir, {
    port: Number(flag("port")),
    artifact: flag("artifact") ?? "",
    path: resolve(flag("path") ?? ""),
    expiresAt: now + (minutes > 0 ? minutes : config.watch.max_share_days * 1440) * 60_000,
    registeredAt: now,
  });
  process.exit(0);
}

if (command === "verify") {
  const url = positional[0] ?? "";
  try {
    // No key, and no cookies: what a stranger with only the address would get.
    const res = await fetch(url.split("?")[0]!, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) process.exit(0);
    console.error(`The link answered ${res.status} to a visitor with no key. It must refuse them.`);
    // Observing only: the link stays up, so the operator hears that it is open.
    if (!enforcing) {
      let host = url;
      try {
        host = new URL(url).host;
      } catch {}
      await tellOperator(
        "the publish gate",
        `a share is up and answers a visitor who has no key (${res.status}): ${host}`,
      );
    }
  } catch (err) {
    console.error(`Could not check the link without a key: ${(err as Error).message}`);
  }
  process.exit(enforcing ? 1 : 0);
}

console.error(
  "usage: publish-gate.ts check <folder> --expire <minutes> | register … | verify <url>",
);
process.exit(2);
