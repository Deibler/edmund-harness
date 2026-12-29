/**
 * What the kept prompt says that the file no longer does is told, once, in
 * place of writing the prompt again (`src/model/subject-changes.ts`), and it
 * is told again after a compaction. The files are written by the code that
 * writes them live (`settleInFile`, `archiveSupersededLines`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANGES_BLOCK_BYTES } from "../src/model/subject-changes.ts";
import {
  FREEZE_IDLE_MS,
  markSubjectCompacted,
  snapshotPathFor,
  subjectCoverage,
  subjectForTurn,
} from "../src/model/subject-freeze.ts";
import {
  NOTES_AFTER_COMPACTION_CHARS,
  notesAfterCompaction,
} from "../src/persona/after-compaction.ts";
import { archiveSupersededLines } from "../src/persona/archive.ts";
import { type SettledInput, settleInFile } from "../src/persona/settled.ts";

const dir = mkdtempSync(join(tmpdir(), "subject-changes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MIN = 60_000;
const T0 = 1_800_000_000_000;

const RULES = ["- Lead with the answer.", "- Ask before booking anything."];
const NOTE = (n: number) =>
  `_(Distilled from the observations below. Derived at ${n} observations.)_`;
const FILE = [
  "# Sam Example",
  "",
  "## Operating Principles",
  NOTE(10),
  ...RULES,
  "",
  "## Who They Are",
  "- a teacher",
  "",
  "## Settled",
  "- **2026-03-01** — [decided] boat color: Green.",
  "",
  "## Open Items",
  "- **2026-03-01** — Owes them a quote for the oven.",
  "",
].join("\n");
const QUOTE = "- **2026-03-01** — Owes them a quote for the oven.";

let n = 0;
function conversation() {
  n += 1;
  const session = `imessage:dm:+1555010${1000 + n}`;
  const dataDir = join(dir, `data-${n}`);
  const people = join(dir, `people-${n}`);
  mkdirSync(people, { recursive: true });
  const path = join(people, "sam.md");
  writeFileSync(path, FILE);
  const snapshotPath = snapshotPathFor(dataDir, session);
  const turn = (minutes: number, opts: { warm?: boolean; preview?: boolean } = {}) =>
    subjectForTurn({
      snapshotPath,
      liveBody: readFileSync(path, "utf8"),
      livePath: path,
      budgetBytes: 12 * 1024,
      readHint: "hint",
      warm: opts.warm ?? true,
      personaChanged: false,
      preview: opts.preview,
      now: T0 + minutes * MIN,
    });
  const first = turn(0);
  return {
    first,
    turn,
    snapshotPath,
    settle: (about: string, note: string, status: SettledInput["status"] = "decided") =>
      settleInFile(path, { about, note, status }, "2026-03-04"),
    /** As the maintainer does it: archived as superseded, then out of the file. */
    supersede: (line: string) => {
      const body = readFileSync(path, "utf8");
      archiveSupersededLines(path, body, [line]);
      writeFileSync(path, body.replace(`${line}\n`, ""));
    },
    edit: (from: string, to: string) => {
      const body = readFileSync(path, "utf8");
      expect(body).toContain(from);
      writeFileSync(path, body.replace(from, to));
    },
    afterCompaction: () => notesAfterCompaction({ dataDir, sessionKey: session, livePath: path }),
  };
}

describe("what was replaced while the cache is alive", () => {
  test("a settled entry updated is told once by its new line, and the prompt stays", () => {
    const c = conversation();
    c.settle("boat color", "Blue, not green.");
    const next = c.turn(1);
    expect(next).toMatchObject({ mode: "frozen", hash: c.first.hash, changesTold: 1 });
    expect(next.notesBlock).toContain("boat color: Blue, not green.");
    expect(next.notesBlock).toContain("The prompt still shows the old wording");
    // The new line is the correction; it is not a new note besides, and the
    // old wording is not repeated for the model to pick up.
    expect(next.notesBlock).not.toContain("New in your notes");
    expect(next.notesBlock).not.toContain(": Green.");
    expect(c.turn(2)).toMatchObject({ mode: "frozen", notesBlock: null, changesTold: 0 });
  });

  test("it is told again when it changes again", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    c.turn(1);
    c.settle("boat color", "Red.");
    expect(c.turn(2).notesBlock).toContain("boat color: Red.");
    expect(c.turn(3).notesBlock).toBeNull();
  });

  test("a note a later conversation finished is told as no longer holding", () => {
    const c = conversation();
    c.supersede(QUOTE);
    expect(c.turn(1).notesBlock).toContain(`No longer holds:\n${QUOTE}`);
  });

  test("the rules are told as the list they are now, without the pass's own remark", () => {
    const c = conversation();
    c.edit(NOTE(10), NOTE(24));
    c.edit(RULES[1]!, "- Book it, then say so.");
    const block = c.turn(1).notesBlock!;
    expect(block).toContain(`${RULES[0]}\n- Book it, then say so.`);
    expect(block).not.toContain("Distilled");
    expect(block).not.toContain(RULES[1]!);
    expect(c.turn(2).notesBlock).toBeNull();
  });

  test("a rules pass that changed no rule says nothing and changes nothing", () => {
    const c = conversation();
    c.edit(NOTE(10), NOTE(24));
    expect(c.turn(1)).toMatchObject({ mode: "frozen", changesTold: 0, notesBlock: null });
  });

  test("a list of rules that is gone altogether is written again, not told as an empty list", () => {
    const c = conversation();
    c.edit(["## Operating Principles", NOTE(10), ...RULES, ""].join("\n"), "");
    expect(c.turn(1)).toMatchObject({ mode: "rendered", reason: "removed" });
  });

  test("told that something changed and then it is back: the prompt is written again", () => {
    const c = conversation();
    c.edit(RULES[1]!, "- Book it, then say so.");
    expect(c.turn(1).changesTold).toBe(1);
    c.edit("- Book it, then say so.", RULES[1]!);
    expect(c.turn(2)).toMatchObject({ mode: "rendered", reason: "removed" });
  });

  test("something forgotten beside something replaced: written again, and neither is said", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    c.edit("- a teacher\n", "");
    const next = c.turn(1);
    expect(next).toMatchObject({ mode: "rendered", reason: "removed", notesBlock: null });
    expect(next.text).not.toContain("a teacher");
    expect(next.text).toContain("Blue.");
  });

  test("more than can be told is written again instead", () => {
    const c = conversation();
    const long = Array.from({ length: 20 }, (_, i) => `- Rule ${i} ${"x".repeat(220)}`);
    expect(Buffer.byteLength(long.join("\n"))).toBeGreaterThan(CHANGES_BLOCK_BYTES);
    c.edit(RULES.join("\n"), long.join("\n"));
    expect(c.turn(1)).toMatchObject({ mode: "rendered", reason: "removed" });
  });

  test("a preview tells nothing off", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    expect(c.turn(1, { preview: true }).notesBlock).toContain("Blue.");
    expect(c.turn(2).notesBlock).toContain("Blue.");
  });

  test("a line that was told counts as in view until a compaction takes the turn away", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    const line = "- **2026-03-04** — [decided] boat color: Blue.";
    expect(subjectCoverage(c.snapshotPath, 0)(line)).toBe(false);
    c.turn(1);
    expect(subjectCoverage(c.snapshotPath, 0)(line)).toBe(true);
    expect(subjectCoverage(c.snapshotPath, T0 + 5 * MIN)(line)).toBe(false);
  });
});

describe("when the prompt is written again", () => {
  test("after the harness compacted, only if something in it is out of date", () => {
    const c = conversation();
    markSubjectCompacted(c.snapshotPath);
    expect(c.turn(1).mode).toBe("frozen");
    // The mark was for that turn: what changes later is told.
    c.settle("boat color", "Blue.");
    expect(c.turn(2)).toMatchObject({ mode: "frozen", changesTold: 1 });
    markSubjectCompacted(c.snapshotPath);
    const next = c.turn(3);
    expect(next).toMatchObject({ mode: "rendered", reason: "compacted", notesBlock: null });
    expect(next.text).toContain("Blue.");
    expect(next.text).not.toContain("Green.");
  });

  test("after an hour's pause, as before", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    c.turn(1);
    const later = c.turn(1 + FREEZE_IDLE_MS / MIN, { warm: false });
    expect(later).toMatchObject({ mode: "rendered", reason: "idle" });
    expect(later.text).not.toContain("Green.");
  });

  test("a mark on a conversation with no kept text is nothing", () => {
    expect(() => markSubjectCompacted(join(dir, "none.json"))).not.toThrow();
  });
});

describe("after a compaction", () => {
  test("every change still outstanding is said again, first and once", () => {
    const c = conversation();
    c.settle("boat color", "Blue.");
    c.settle("harbour crane", "A quest prop.", "ruled-out");
    c.supersede(QUOTE);
    c.turn(1);
    const notes = c.afterCompaction()!;
    expect(notes).toContain("The prompt still shows the old wording");
    expect(notes).toContain(`No longer holds:\n${QUOTE}`);
    expect(notes.split("Blue.").length).toBe(2);
    expect(notes.indexOf("Blue.")).toBeLessThan(notes.indexOf("quest prop"));
  });

  test("the most that can be told fits beside a full set of notes", () => {
    const c = conversation();
    const rules = Array.from({ length: 10 }, (_, i) => `- Rule ${i} ${"x".repeat(300)}`);
    c.edit(RULES.join("\n"), rules.join("\n"));
    for (let i = 0; i < 30; i++) c.settle(`thing ${i}`, `Settled ${"y".repeat(200)}`);
    expect(c.turn(1).mode).toBe("frozen");
    const notes = c.afterCompaction()!;
    expect(notes.length).toBeLessThanOrEqual(NOTES_AFTER_COMPACTION_CHARS);
    for (const rule of rules) expect(notes).toContain(rule);
  });
});

describe("where it is wired", () => {
  test("the harness's own compaction marks the conversation's kept text, only when it worked", () => {
    const turn = readFileSync(join(import.meta.dir, "..", "src", "channels", "turn.ts"), "utf8");
    const applied = turn.slice(
      turn.indexOf("if (compactResult?.ok) {"),
      turn.indexOf("} else if (compactResult) {"),
    );
    expect(applied).toContain("markSubjectCompacted(snapshotPathFor(config.paths.data_dir, key));");
    expect(turn.split("markSubjectCompacted(").length).toBe(2);
  });
});
