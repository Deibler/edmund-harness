/**
 * Anybody on the internet can be a visitor, and with IPv6 a new one for every
 * request. What that lets a stranger do to the operator's phone, the daemon's
 * memory and the list of real incidents is held here.
 *
 * No address here is anybody's. Where a text is expected it is a private or a
 * benchmarking one: an incident from a documentation address is a drill's, and
 * nobody is texted about a drill.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorAlert } from "../src/alerts/operator-alert.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { type Hit, Inbound } from "../src/security/watch/inbound.ts";
import { blockedReason, useBlocklist } from "../src/util/blocklist.ts";
import { channelFile, utcDay } from "../src/util/log-files.ts";
import { installLogSink, uninstallLogSink } from "../src/util/log-sink.ts";
import { log } from "../src/util/log.ts";
import { floodAlert } from "../src/watch/flood-alert.ts";
import { InboundWatch } from "../src/watch/inbound-watch.ts";
import { type Incident, readReply } from "../src/watch/incidents.ts";
import { textOperator } from "../src/watch/runtime.ts";
import { Watch } from "../src/watch/service.ts";

let root: string;
let texts: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "watch-strangers-"));
  mkdirSync(join(root, "data", "watch"), { recursive: true });
  useBlocklist(join(root, "data", "watch", "blocked.json"));
  texts = [];
});
afterEach(() => {
  useBlocklist(null);
  uninstallLogSink();
  rmSync(root, { recursive: true, force: true });
});

const refused = (ip: string, over: Partial<Hit> = {}): Hit => ({
  at: Date.now(),
  ip,
  server: "webchat",
  method: "GET",
  path: "/api/start",
  status: 401,
  probes: [],
  client: "browser",
  ...over,
});
const quietly = () => ({ listed: [], asn: null, org: "", network: "unknown" as const });

const alert = () =>
  new OperatorAlert({
    operatorHandle: "+15550100050",
    minIntervalMinutes: 30,
    send: async ({ text }) => {
      texts.push(text ?? "");
      return { ok: true } as never;
    },
  });

/** The watch as the daemon has it: what comes in, what is recorded, and the operator's phone. */
function watching(mode: "observe" | "enforce" = "observe") {
  const dataDir = join(root, "data");
  const config = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
  });
  const watch = new Watch({
    config,
    dataDir,
    repoRoot: root,
    mode,
    judge: async () => null,
    holdMs: 1,
    notify: textOperator(alert()),
    stopTurn: async () => true,
    membersOf: () => [],
    isOperatorChat: () => false,
    labelOf: () => "",
    knownHostsFile: null,
  });
  const inbound = new InboundWatch({
    dataDir,
    logsDir: join(root, "logs"),
    mode,
    judge: async () => null,
    record: (incident) => watch.record(incident),
  });
  return { watch, inbound };
}

describe("one line with many addresses", () => {
  test("is one visitor: one review, one block, however many addresses it speaks from", () => {
    const inbound = new Inbound(quietly);
    const reviews: string[] = [];
    const blocks: string[] = [];
    for (let i = 0; i < 60; i++) {
      const outcome = inbound.observe(refused(`2001:db8:1:2::${(i + 1).toString(16)}`));
      reviews.push(...outcome.reviews.map((r) => `${r.reason} ${r.subject}`));
      if (outcome.block) blocks.push(outcome.block.target);
    }
    expect(reviews).toEqual(["brute-force 2001:db8:1:2::/64"]);
    expect(blocks).toEqual(["2001:db8:1:2::/64"]);
    expect(inbound.size()).toBe(1);
  });

  test("more lines than can be kept push out the one not heard from for longest", () => {
    const inbound = new Inbound(quietly);
    const line = (n: number) =>
      `2001:db8:${(n >> 16).toString(16)}:${(n & 0xffff).toString(16)}::1`;
    const asking = (n: number) => inbound.observe(refused(line(n)));
    for (let n = 0; n < 20_000; n++) asking(n);
    asking(0);
    for (let n = 20_000; n < 20_050; n++) asking(n);
    expect(inbound.size()).toBe(20_000);
    expect([0, 1].map((n) => inbound.scoreOf(line(n), Date.now()) > 0)).toEqual([true, false]);
  });

  test("is blocked whole, however the next address is written", async () => {
    const { inbound } = watching("enforce");
    for (let i = 1; i <= 8; i++) await inbound.take(refused(`2001:db8::${i}`));
    for (const next of ["2001:db8::ffff", "2001:0db8:0000:0000:1:2:3:4"]) {
      expect([next, blockedReason(next)]).toEqual([next, expect.stringContaining("refusals")]);
    }
    expect(blockedReason("2001:db8:0:1::1")).toBeNull();
  });
});

describe("the operator's phone", () => {
  test("a crowd of strangers is one text, and all of them are on record", async () => {
    const { watch, inbound } = watching();
    for (let line = 0; line < 15; line++) {
      for (let i = 1; i <= 8; i++) {
        await inbound.take(refused(`fd00:0:1:${line.toString(16)}::${i}`));
      }
    }
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("refusals in ten minutes");
    expect(watch.incidents.open()).toHaveLength(15);
  });

  test("another kind of trouble is still told at once", async () => {
    const { inbound, watch } = watching();
    for (let i = 1; i <= 8; i++) await inbound.take(refused("198.18.0.44"));
    await watch.record({
      ...watch.incidents.open()[0]!,
      id: "ZZZZ",
      kind: "canary",
      what: "a planted key was on its way out",
    });
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("a planted key was on its way out");
  });

  test("past the hour's reviews a stranger is blocked and is no incident", async () => {
    const { watch, inbound } = watching("enforce");
    for (let line = 0; line < 30; line++) {
      for (let i = 1; i <= 8; i++) {
        await inbound.take(refused(`fd00:0:1:${line.toString(16)}::${i}`));
      }
    }
    expect(watch.incidents.open()).toHaveLength(20);
    expect(blockedReason("fd00:0:1:1d::9")).not.toBeNull();
  });

  test("a bare OK answers the alert that was texted, not a newer one that was not", async () => {
    const { watch, inbound } = watching();
    for (const ip of ["198.18.0.44", "198.18.0.45"]) {
      for (let i = 0; i < 8; i++) await inbound.take(refused(ip));
    }
    const open = watch.incidents.open();
    expect(open.map((i: Incident) => i.where)).toEqual(["198.18.0.45", "198.18.0.44"]);
    expect(readReply("OK", open, true, Date.now())).toMatchObject({
      word: "ok",
      incident: { where: "198.18.0.44" },
    });
  });

  test("many addresses flooding at once are one text", async () => {
    installLogSink(join(root, "logs"), "", "daemon.log", { echo: false, instrument: false });
    log.event("security", "inbound", "flood from 192.0.2.1 on webchat: before", { kind: "flood" });
    const check = floodAlert(join(root, "logs"), alert());
    check();
    expect(texts).toEqual([]);
    for (let i = 2; i < 40; i++) {
      const msg = `flood from 192.0.2.${i} on webchat: 300 requests in a minute`;
      log.event("security", "inbound", msg, { kind: "flood" });
      if (i % 10 === 0) check();
    }
    check();
    await Bun.sleep(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("flood from 192.0.2.2 on webchat");
  });

  test("a line that is no record does not stop the check", async () => {
    const check = floodAlert(join(root, "logs"), alert());
    mkdirSync(join(root, "logs", "security"), { recursive: true });
    const file = channelFile(join(root, "logs"), "security", utcDay());
    await Bun.write(file, 'null\n{"half":\n7\n');
    expect(check).not.toThrow();
  });
});

test("a refusal costs the same however many came before it", () => {
  const inbound = new Inbound(quietly);
  const timed = (n: number) => {
    const started = performance.now();
    for (let i = 0; i < n; i++) inbound.observe(refused("192.0.2.44"));
    return performance.now() - started;
  };
  timed(5_000);
  // Kept whole and copied each time, the refusals of 60,000 requests took 20 s.
  expect(timed(60_000)).toBeLessThan(3_000);
});
