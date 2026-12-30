/**
 * The way in to the website: links and codes that work once, devices that end,
 * and a database that opens nothing for whoever copies it.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessStore, normalizeCode } from "../src/webchat/access.ts";

const SAM = "imessage:dm:+15550100001";
const PAT = "imessage:dm:+15550100002";
const MINUTE = 60_000;
const DAY = 86_400_000;

let dataDir: string;
let now: number;
let access: AccessStore;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-access-"));
  now = 1_800_000_000_000;
  access = new AccessStore(
    dataDir,
    Buffer.alloc(32, 7),
    { linkMinutes: 30, idleDays: 14, maxDays: 90 },
    () => now,
  );
});
afterEach(() => {
  access.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("an invitation", () => {
  test("opens its own conversation, once, by link or by code but not both", () => {
    const a = access.invite(SAM);
    expect(access.redeem({ ticket: a.ticket })).toBe(SAM);
    expect(access.redeem({ ticket: a.ticket })).toBeNull();
    expect(access.redeem({ code: a.code })).toBeNull();

    const b = access.invite(PAT);
    expect(access.redeem({ code: ` ${b.code.toLowerCase().replaceAll("-", " ")} ` })).toBe(PAT);
    expect(access.redeem({ ticket: b.ticket })).toBeNull();
  });

  test("expires, and is used up by being tried late", () => {
    const { ticket } = access.invite(SAM);
    now += 30 * MINUTE;
    expect(access.redeem({ ticket })).toBeNull();
    now -= 30 * MINUTE;
    expect(access.redeem({ ticket })).toBeNull();
  });

  test("the oldest of too many open ones is closed", () => {
    const all = Array.from({ length: 13 }, () => {
      now += 1;
      return access.invite(SAM);
    });
    expect(access.redeem({ ticket: all[0]!.ticket })).toBeNull();
    expect(access.redeem({ ticket: all[1]!.ticket })).toBe(SAM);
    expect(access.redeem({ ticket: all[12]!.ticket })).toBe(SAM);
  });

  test("the code is long enough that guessing at it is hopeless", () => {
    const code = normalizeCode(access.invite(SAM).code);
    expect(code).toMatch(/^[23456789BCDFGHJKMNPQRSTVWXYZ]{9}$/);
    // 28^9 is about 10^13.
    expect(28 ** code.length).toBeGreaterThan(1e13);
  });

  test("nothing else is a ticket or a code", () => {
    const { ticket, code } = access.invite(SAM);
    expect(access.redeem({ ticket: "" })).toBeNull();
    expect(access.redeem({ code: "" })).toBeNull();
    // Neither works in the other's place.
    expect(access.redeem({ ticket: normalizeCode(code) })).toBeNull();
    expect(access.redeem({ code: ticket })).toBeNull();
    expect(access.redeem({ ticket })).toBe(SAM);
  });
});

describe("a device", () => {
  test("is its own conversation's, and a made-up cookie is nobody's", () => {
    const { token, device } = access.addDevice(SAM, "Chrome on Windows");
    expect(access.deviceFor(token)).toMatchObject({ id: device.id, sessionKey: SAM });
    expect(access.deviceFor(`${token}x`)).toBeNull();
    expect(access.deviceFor("")).toBeNull();
  });

  test("ends when unused, and in time whatever its use", () => {
    const idle = access.addDevice(SAM, "Safari on Mac").token;
    now += 14 * DAY + 1;
    expect(access.deviceFor(idle)).toBeNull();

    const busy = access.addDevice(SAM, "Safari on Mac").token;
    for (let day = 0; day < 90; day += 10) {
      expect(access.deviceFor(busy)).not.toBeNull();
      now += 10 * DAY;
    }
    now += 1;
    expect(access.deviceFor(busy)).toBeNull();
    expect(access.devices(SAM)).toEqual([]);
  });

  test("is signed out by its own conversation only", () => {
    const sam = access.addDevice(SAM, "Safari on Mac");
    const pat = access.addDevice(PAT, "Chrome on Windows");
    expect(access.signOut(PAT, sam.device.id)).toBe(0);
    expect(access.isSignedIn(sam.device.id)).toBe(true);
    expect(access.signOut(SAM, sam.device.id)).toBe(1);
    expect(access.deviceFor(sam.token)).toBeNull();
    expect(access.deviceFor(pat.token)).not.toBeNull();
  });

  test("signing out everywhere also closes links not used yet", () => {
    const { token } = access.addDevice(SAM, "Safari on Mac");
    const { ticket } = access.invite(SAM);
    expect(access.signOut(SAM)).toBe(1);
    expect(access.deviceFor(token)).toBeNull();
    expect(access.redeem({ ticket })).toBeNull();
  });
});

test("the database holds none of the secrets it checks", () => {
  const { ticket, code } = access.invite(SAM);
  const { token } = access.addDevice(SAM, "Safari on Mac");
  const db = new Database(join(dataDir, "db", "webchat.db"), { readonly: true });
  const dump = JSON.stringify([
    db.query("SELECT * FROM invitations").all(),
    db.query("SELECT * FROM devices").all(),
  ]);
  db.close();
  expect(dump).toContain(SAM);
  for (const secret of [ticket, code, normalizeCode(code), token]) {
    expect(dump).not.toContain(secret);
  }
});
