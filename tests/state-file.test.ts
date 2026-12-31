/**
 * A save replaces a state file whole or leaves it alone.
 *
 * Written in place, a file is emptied before it is filled: a full disk or a
 * kill in between leaves it cut off. The readers took anything they could not
 * parse for an empty state, and the next save then wrote that over the rest.
 *
 * How it is checked: a second name (a hard link) is given to the file before
 * the save. Written in place, both names show the new text; replaced, the
 * second still shows the old one, which is what a cut-off write would have
 * left behind too.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setChipInOff } from "../src/gating/chip-in.ts";
import { archivePersonFile } from "../src/persona/archive.ts";
import { portalGeneration, revokePortalLinks } from "../src/portal/token.ts";
import { readConsentDb, revokeConsentFor } from "../src/skills/consent.ts";
import { pruneUsage } from "../src/skills/usage.ts";
import { atomicWriteFileSync } from "../src/util/atomic-write.ts";
import { readJsonState, writeJsonState } from "../src/util/state-file.ts";

const root = mkdtempSync(join(tmpdir(), "state-file-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const mode = (p: string) => statSync(p).mode & 0o777;
const asides = (p: string) =>
  readdirSync(dirname(p)).filter((n) => n.startsWith(`${p.split("/").pop()}.unreadable-`));

describe("atomicWriteFileSync", () => {
  test("keeps the permissions the file had, and sets the ones asked for", () => {
    const p = join(root, "mode.txt");
    atomicWriteFileSync(p, "a", { mode: 0o600 });
    expect(mode(p)).toBe(0o600);
    atomicWriteFileSync(p, "b");
    expect(mode(p)).toBe(0o600);
    expect(readFileSync(p, "utf8")).toBe("b");
  });

  test("writes the file behind a link and leaves the link a link", () => {
    const real = join(root, "real.txt");
    const link = join(root, "link.txt");
    writeFileSync(real, "a");
    symlinkSync(real, link);
    atomicWriteFileSync(link, "b");
    expect(readFileSync(real, "utf8")).toBe("b");
  });

  test("a write that fails leaves the old file and no temp file", () => {
    const dir = join(root, "shut");
    mkdirSync(dir);
    const p = join(dir, "x.json");
    writeFileSync(p, "old");
    chmodSync(dir, 0o500);
    try {
      expect(() => atomicWriteFileSync(p, "new")).toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  test("refuses runaway text unless the file may be long", () => {
    const p = join(root, "long.txt");
    const body = "x".repeat(1024 * 1024 + 1);
    expect(() => atomicWriteFileSync(p, body)).toThrow("refusing to write");
    atomicWriteFileSync(p, body, { maxBytes: Number.POSITIVE_INFINITY });
    expect(statSync(p).size).toBe(body.length);
  });
});

describe("a state file that does not parse", () => {
  test("is read as empty, with its bytes kept once however often it is read", () => {
    const p = join(root, "torn.json");
    writeFileSync(p, '{"entries":[{"key":"mi');
    expect(readJsonState(p)).toBeUndefined();
    expect(readJsonState(p)).toBeUndefined();
    writeJsonState(p, { entries: [] });
    expect(asides(p)).toHaveLength(1);
    expect(readFileSync(join(root, asides(p)[0]!), "utf8")).toBe('{"entries":[{"key":"mi');
    expect(readJsonState(p)).toEqual({ entries: [] });
    expect(asides(p)).toHaveLength(1);
  });

  test("a missing file is no state, and nothing is kept", () => {
    const p = join(root, "never.json");
    expect(readJsonState(p)).toBeUndefined();
    expect(asides(p)).toEqual([]);
  });
});

/** Each saves over a file that already holds something. */
const bullets = Array.from(
  { length: 200 },
  (_, i) => `- **2026-0${1 + (i % 6)}-1${i % 9}** — note ${i}: ${"words ".repeat(12)}`,
).join("\n");
const savers: Record<string, { path: string; before: string; save: (path: string) => void }> = {
  "a person's file, when old notes are archived": {
    path: join(root, "people", "p.md"),
    before: `# Sam\n\n## What I've Learned\n${bullets}\n`,
    save: (p) => {
      archivePersonFile(basename(p), dirname(p));
    },
  },
  "skill consents": {
    path: join(root, "data", "consent.json"),
    before: JSON.stringify({
      version: 1,
      asks: {},
      decisions: { "video|imessage:dm:+15550100001": { decision: "allow", at_ms: 1 } },
    }),
    save: (p) => revokeConsentFor("video", p),
  },
  "revoked portal links": {
    path: join(root, "state", "portal-generations.json"),
    before: '{"imessage:dm:+15550100002":3}',
    save: () => {
      revokePortalLinks(root, "imessage:dm:+15550100001");
    },
  },
  "the log of skill reads, when old ones are dropped": {
    path: join(root, "state", "skill-usage.jsonl"),
    before: `${JSON.stringify({ skill: "video", session: "s", at_ms: 1 })}\n`,
    save: () => {
      pruneUsage(root, 1);
    },
  },
  "the groups that told him to stay out": {
    path: join(root, "state", "chip-in-off.json"),
    before: '{"any;+;chat1":"2026-12-30T00:00:00.000Z"}',
    save: () => setChipInOff(root, "any;+;chat2", true),
  },
};

describe("a save replaces the file; it never empties it first", () => {
  for (const [name, s] of Object.entries(savers)) {
    test(name, () => {
      mkdirSync(dirname(s.path), { recursive: true });
      writeFileSync(s.path, s.before);
      const second = `${s.path}.second-name`;
      linkSync(s.path, second);
      s.save(s.path);
      expect(readFileSync(s.path, "utf8") === s.before).toBe(false);
      expect(readFileSync(second, "utf8") === s.before).toBe(true);
    });
  }
});

test("a consent file that was cut off is kept, and reads as nobody asked", () => {
  const p = join(root, "torn-consent.json");
  writeFileSync(p, '{"version":1,"decisions":{"video|x"');
  expect(readConsentDb(p)).toEqual({ version: 1, asks: {}, decisions: {} });
  expect(asides(p)).toHaveLength(1);
});

test("a cut-off record of revoked links is kept", () => {
  const p = join(root, "torn", "state", "portal-generations.json");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '{"imessage:dm:+155501');
  expect(portalGeneration(join(root, "torn"), "imessage:dm:+15550100001")).toBe(0);
  expect(asides(p)).toHaveLength(1);
  expect(existsSync(p)).toBe(true);
});
