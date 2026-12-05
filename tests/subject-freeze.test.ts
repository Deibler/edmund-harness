/**
 * The subject text a conversation's prompt carries is held still while the
 * cache is alive (`src/model/subject-freeze.ts`): inside the hour the prompt
 * does not change though the file does, what was added reaches the model
 * once through the envelope, and a correction refreshes it at once.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FREEZE_IDLE_MS,
  FREEZE_MAX_AGE_MS,
  NOTES_BLOCK_BYTES,
  archivePathOf,
  snapshotPathFor,
  subjectForTurn,
} from "../src/model/subject-freeze.ts";
import { buildSystemPrompt } from "../src/model/system-prompt.ts";
import { archivePathFor } from "../src/persona/archive.ts";

const dir = mkdtempSync(join(tmpdir(), "subject-freeze-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MIN = 60_000;
const T0 = 1_800_000_000_000;

const FILE = [
  "# Sam Example",
  "",
  "## Who They Are",
  "- a teacher",
  "",
  "## Open Items",
  "- call about the boiler",
  "",
].join("\n");

let n = 0;
function conversation() {
  n += 1;
  const livePath = join(dir, `people-${n}`, "15550100000.md");
  mkdirSync(join(dir, `people-${n}`), { recursive: true });
  const snapshotPath = snapshotPathFor(join(dir, `data-${n}`), `imessage:dm:+1555010000${n}`);
  let body = FILE;
  const turn = (at: number, opts: { warm?: boolean; personaChanged?: boolean } = {}) =>
    subjectForTurn({
      snapshotPath,
      liveBody: body,
      livePath,
      budgetBytes: 12 * 1024,
      readHint: "The whole file: `read_person_file`.",
      warm: opts.warm ?? false,
      personaChanged: opts.personaChanged ?? false,
      now: at,
    });
  return {
    livePath,
    turn,
    edit: (next: string) => {
      body = next;
    },
  };
}

describe("the subject text while the cache is alive", () => {
  test("inside the hour the text stays as it was and a new line reaches the envelope once", () => {
    const c = conversation();
    const first = c.turn(T0);
    expect(first).toMatchObject({
      mode: "rendered",
      reason: "first",
      text: FILE,
      notesBlock: null,
    });

    c.edit(FILE.replace("- call about the boiler", "- call about the boiler\n- book the dentist"));
    const second = c.turn(T0 + 10 * MIN);
    expect(second).toMatchObject({ mode: "frozen", text: FILE, hash: first.hash });
    expect(second.notesBlock).toContain("Open Items:\n- book the dentist");

    const third = c.turn(T0 + 20 * MIN);
    expect(third).toMatchObject({ mode: "frozen", hash: first.hash, notesBlock: null });
  });

  test("a conversation idle past the cache's life is rendered afresh, unless a worker kept it", () => {
    const c = conversation();
    c.turn(T0);
    c.edit(`${FILE}- one more\n`);
    expect(c.turn(T0 + FREEZE_IDLE_MS, { warm: true }).mode).toBe("frozen");
    const later = c.turn(T0 + FREEZE_IDLE_MS * 3);
    expect(later).toMatchObject({ mode: "rendered", reason: "idle" });
    expect(later.text).toContain("- one more");
  });

  test("text older than its limit is rendered at the next cold start", () => {
    const c = conversation();
    c.turn(T0);
    for (let t = T0; t < T0 + FREEZE_MAX_AGE_MS; t += 30 * MIN) c.turn(t, { warm: true });
    expect(c.turn(T0 + FREEZE_MAX_AGE_MS + MIN)).toMatchObject({ mode: "rendered", reason: "age" });
  });

  test("a shared persona edit renders it only when the prompt is being rewritten anyway", () => {
    const c = conversation();
    c.turn(T0);
    expect(c.turn(T0 + MIN, { warm: true, personaChanged: true }).mode).toBe("frozen");
    expect(c.turn(T0 + 2 * MIN, { personaChanged: true })).toMatchObject({ reason: "persona" });
  });

  test("a line the model was shown that is gone from the file refreshes it at once, warm or not", () => {
    const c = conversation();
    const first = c.turn(T0);
    c.edit(FILE.replace("- a teacher", "- a nurse"));
    const next = c.turn(T0 + MIN, { warm: true });
    expect(next).toMatchObject({ mode: "rendered", reason: "removed" });
    expect(next.hash).not.toBe(first.hash);
    expect(next.text).toContain("- a nurse");
    expect(next.text).not.toContain("- a teacher");
  });

  test("a line moved to the archive is not a correction", () => {
    const c = conversation();
    c.turn(T0);
    mkdirSync(join(c.livePath, "..", "archive"), { recursive: true });
    writeFileSync(
      archivePathOf(c.livePath),
      "# Sam Example\n\n## Archived 2026-12-05\n- call about the boiler\n",
    );
    c.edit(FILE.replace("- call about the boiler\n", ""));
    expect(c.turn(T0 + MIN).mode).toBe("frozen");
  });

  test("many new lines are held to the block's size, newest kept, the rest counted", () => {
    const c = conversation();
    c.turn(T0);
    const extra = Array.from(
      { length: 60 },
      (_, i) => `- new note ${i + 1} ${"x".repeat(40)}`,
    ).join("\n");
    c.edit(`${FILE}${extra}\n`);
    const block = c.turn(T0 + MIN).notesBlock!;
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(NOTES_BLOCK_BYTES);
    expect(block).toContain("- new note 60 ");
    expect(block).not.toContain("- new note 1 ");
    expect(block).toMatch(/\(\d+ more not shown here\. The whole file: `read_person_file`\.\)$/);
    expect(c.turn(T0 + 2 * MIN).notesBlock).toBeNull();
  });

  test("the archive path agrees with the archiver's", () => {
    const live = "/x/persona/people/15550100000.md";
    expect(archivePathOf(live)).toBe(archivePathFor(live));
  });
});

describe("the prompt built from kept text", () => {
  test("the kept text is what goes in, not the live file", () => {
    const ctx = {
      senderLabel: "Sam",
      senderHandle: "+15550100099",
      isGroup: false,
      sandboxPath: "/tmp/none",
    };
    const a = buildSystemPrompt({ ...ctx, subjectText: "## Who They Are\n- kept line" });
    expect(a).toContain("# About Sam\n\n## Who They Are\n- kept line");
    expect(buildSystemPrompt({ ...ctx, subjectText: "" })).not.toContain("# About Sam");
  });
});
