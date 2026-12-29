/**
 * What strangers can make the harness write down. A request costs them
 * nothing, and a disk that is full stops the daemon and everything beside it.
 *
 * Every address is from the ranges reserved for documentation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fromSomeoneSignedIn, withAccessLog } from "../src/util/access-log.ts";
import {
  type ChannelRecord,
  ChannelTail,
  channelFile,
  readChannel,
  runLogJanitor,
  utcDay,
} from "../src/util/log-files.ts";
import { installLogSink, uninstallLogSink } from "../src/util/log-sink.ts";
import { log } from "../src/util/log.ts";

let dir = "";
let server = "";
const realNow = Date.now;
let now = 0;
let nth = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "access-strangers-"));
  installLogSink(dir, "", "daemon.log", { echo: false, instrument: false });
  // The counts are kept for ten minutes, by server: each test has its own of both.
  now = realNow() + ++nth * 3_600_000;
  Date.now = () => now;
  server = `site-${nth}`;
});
afterEach(() => {
  Date.now = realNow;
  uninstallLogSink();
  rmSync(dir, { recursive: true, force: true });
});

const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
/** As the tunnel hands a request over. */
const asked = (ip: string, path: string, method = "GET") =>
  new Request(`http://chat.example.com${path}`, { method, headers: { "cf-connecting-ip": ip } });
const answering = (status: number) =>
  withAccessLog({ name: server, closed: () => false }, () => new Response("", { status: status }));
const recorded = (channel: "net-in" | "security" = "net-in"): ChannelRecord[] =>
  readChannel(dir, channel, 0).filter((r) => r.fields?.server === server);

describe("one client", () => {
  test("a path of thousands of letters is kept as its beginning", async () => {
    await answering(404)(asked("192.0.2.10", `/${"a".repeat(8_000)}`), loopback);
    const [record] = recorded();
    expect((record!.fields!.path as string).length).toBeLessThanOrEqual(201);
    expect(JSON.stringify(record).length).toBeLessThan(1_000);
  });

  test("has its share of records, whichever of its addresses it asks from", async () => {
    const serve = answering(404);
    for (let i = 0; i < 2_600; i++) {
      await serve(asked(`2001:db8:5:5::${(i + 1).toString(16)}`, `/${i}`), loopback);
    }
    expect(recorded()).toHaveLength(2_000);
    // Somebody else's are not touched by it, and that it happened is said once.
    await serve(asked("192.0.2.77", "/mine"), loopback);
    expect(recorded().at(-1)!.fields).toMatchObject({ via: "192.0.2.77", path: "/mine" });
    expect(recorded("security").filter((r) => r.fields!.kind === "unrecorded")).toHaveLength(1);
  });

  test("past its share, what it does signed in and its tries to sign in are still written", async () => {
    const serve = withAccessLog({ name: server, closed: () => false }, (req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/open") return new Response("", { status: 403 });
      if (pathname === "/api/messages") fromSomeoneSignedIn(req);
      return new Response("", { status: pathname === "/api/messages" ? 200 : 404 });
    });
    for (let i = 0; i < 2_100; i++) await serve(asked("192.0.2.10", `/${i}`), loopback);
    await serve(asked("192.0.2.10", "/api/open", "POST"), loopback);
    await serve(asked("192.0.2.10", "/api/messages", "POST"), loopback);
    const last = recorded().slice(-2);
    expect(last.map((r) => r.fields!.path)).toEqual(["/api/open", "/api/messages"]);
    expect(recorded("security").at(-1)!.fields).toMatchObject({ path: "/api/open", status: 403 });
  });
});

describe("a whole day", () => {
  /** Today's file at its limit, without writing it: the hole takes no room. */
  const fill = () => {
    const file = channelFile(dir, "net-in", utcDay(now));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    truncateSync(file, 256 * 1024 * 1024);
    return new ChannelTail(dir, "net-in", now);
  };

  test("full: strangers are no longer written down, people and sign-ins are, and it is said once", async () => {
    const tail = fill();
    const serve = withAccessLog({ name: server, closed: () => false }, (req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/messages") fromSomeoneSignedIn(req);
      return new Response("", { status: pathname === "/api/open" ? 403 : 200 });
    });
    for (let i = 0; i < 50; i++) await serve(asked(`192.0.2.${i + 1}`, `/${i}`), loopback);
    await serve(asked("192.0.2.200", "/api/open", "POST"), loopback);
    await serve(asked("192.0.2.201", "/api/messages", "POST"), loopback);
    // Not through the tunnel: somebody at the machine.
    await serve(new Request("http://127.0.0.1/local", { method: "PUT" }), loopback);
    expect(tail.read(now).map((r) => r.fields!.path)).toEqual([
      "/api/open",
      "/api/messages",
      "/local",
    ]);
    const said = readChannel(dir, "security", 0).filter((r) => r.fields?.kind === "record-full");
    expect(said).toHaveLength(1);
  });

  test("the size is looked at now and then, and a day that cannot be read has room", async () => {
    const serve = answering(404);
    await serve(asked("192.0.2.10", "/first"), loopback);
    const tail = fill();
    await serve(asked("192.0.2.10", "/within-two-seconds"), loopback);
    expect(tail.read(now).map((r) => r.fields!.path)).toEqual(["/within-two-seconds"]);
    now += 2_000;
    await serve(asked("192.0.2.10", "/after"), loopback);
    expect(tail.read(now)).toEqual([]);
    rmSync(channelFile(dir, "net-in", utcDay(now)));
    now += 2_000;
    await serve(asked("192.0.2.10", "/again"), loopback);
    expect(recorded().map((r) => r.fields!.path)).toEqual(["/again"]);
  });
});

test("what strangers add to the security record has an end, and a try to sign in has its own", async () => {
  const refusing = answering(403);
  // A thousand lines of internet, each refused a few times.
  for (let i = 0; i < 1_000; i++) {
    const ip = `2001:db8:${i.toString(16)}::1`;
    for (let n = 0; n < 5; n++) await refusing(asked(ip, `/${n}`), loopback);
  }
  const before = recorded("security").length;
  expect(before).toBeLessThanOrEqual(4_000);
  await refusing(asked("2001:db8:ffff::1", "/api/open", "POST"), loopback);
  expect(recorded("security")).toHaveLength(before + 1);
});

test("a full disk of requests does not push out the record of who was here", async () => {
  const day = utcDay(now - 5 * 86_400_000);
  for (const channel of ["net-in", "security"] as const) {
    const file = channelFile(dir, channel, day);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "x".repeat(2 << 20));
  }
  const policy = { retentionDays: 30, compressAfterDays: 30, maxTotalMb: 1, captureMaxMb: 1 };
  await runLogJanitor(dir, policy, ["daemon.log"], now);
  expect(existsSync(channelFile(dir, "net-in", day))).toBe(false);
  expect(existsSync(channelFile(dir, "security", day))).toBe(true);
});

describe("reading a channel as it grows", () => {
  const line = (n: number) =>
    `${JSON.stringify({ ts: new Date(now).toISOString(), msg: `${n}` })}\n`;
  const said = (records: ChannelRecord[]) => records.map((r) => r.msg);
  const today = () => {
    const file = channelFile(dir, "net-in", utcDay(now));
    mkdirSync(dirname(file), { recursive: true });
    return file;
  };

  test("each line once, from where it began, and a half-written one when it is whole", () => {
    writeFileSync(today(), line(1));
    const tail = new ChannelTail(dir, "net-in", now);
    expect(tail.read(now)).toEqual([]);
    appendFileSync(today(), line(2) + line(3).slice(0, 10));
    expect(said(tail.read(now))).toEqual(["2"]);
    appendFileSync(today(), line(3).slice(10));
    expect(said(tail.read(now))).toEqual(["3"]);
    expect(tail.read(now)).toEqual([]);
  });

  test("goes on into the next day, and starts again in a file that was emptied", () => {
    const tail = new ChannelTail(dir, "net-in", now);
    writeFileSync(today(), `${line(1)}{"never finished`);
    now += 86_400_000;
    writeFileSync(today(), line(2));
    const read = [...said(tail.read(now)), ...said(tail.read(now)), ...said(tail.read(now))];
    expect(read).toEqual(["1", "2"]);
    writeFileSync(today(), "");
    tail.read(now);
    appendFileSync(today(), line(3));
    expect(said(tail.read(now))).toEqual(["3"]);
  });

  test("a line longer than one read is stepped over, and what follows is read", () => {
    const tail = new ChannelTail(dir, "net-in", now);
    writeFileSync(today(), `${"x".repeat(9 << 20)}\n${line(4)}`);
    const read = [1, 2, 3].flatMap(() => said(tail.read(now)));
    expect(read).toEqual(["4"]);
  });
});

test("requests that look alike are not dropped for it: each was somebody's", async () => {
  const serve = answering(404);
  for (let i = 0; i < 1_500; i++) await serve(asked(`192.0.2.${i % 250}`, "/same"), loopback);
  expect(recorded()).toHaveLength(1_500);
  log.info("cron", "still writing");
  expect(readChannel(dir, "cron", 0)).toHaveLength(1);
});
