/**
 * What a compaction takes out of the context is on disk first, and the model
 * is told where (src/claude/work-record.ts). The summary is short because of
 * it: 76 of 90 questions about three real conversations were answered from
 * the short summary alone, 83 and 85 with the record (2026-12-29).
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPACT_INSTRUCTIONS } from "../src/claude/auto-compact.ts";
import {
  WORK_RECORD_DIR,
  WORK_RECORD_KEEP_DAYS,
  buildWorkRecord,
  recordNote,
  searchWorkRecords,
  workRecords,
  writeWorkRecord,
} from "../src/claude/work-record.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { workRecordTools } from "../src/mcp/tools/work-record.ts";
import { DEFAULT_ARTIFACT_EXTENSIONS, walkSandboxes } from "../src/memory/artifact-walk.ts";
import { POST_COMPACT_NOTES_SCRIPT, PRE_COMPACT_HOOK_SCRIPT } from "../src/model/direct-env.ts";

const root = mkdtempSync(join(tmpdir(), "work-record-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const sandbox = () => {
  const dir = join(root, `sb-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const at = "2026-12-29T17:05:00.000Z";
const row = (o: object) => JSON.stringify({ timestamp: at, ...o });
const said = (type: "user" | "assistant", content: unknown, more: object = {}) =>
  row({ type, message: { content }, ...more });
const TRANSCRIPT = [
  said("user", "BEFORE-THE-LAST-COMPACTION"),
  row({ type: "system", subtype: "compact_boundary" }),
  said("user", "THE-OPENING-SUMMARY", { isCompactSummary: true }),
  said("user", "a caveat of the CLI's own", { isMeta: true }),
  said("user", "<command-name>/compact</command-name>"),
  said("user", [
    { type: "text", text: "<system-reminder>\nthe CLI's environment\n</system-reminder>" },
  ]),
  said("user", "price the harbour crane"),
  said("assistant", [
    { type: "text", text: "Looking now." },
    { type: "tool_use", name: "Bash", input: { command: "quote --crane 7\n--long" } },
  ]),
  said("user", [
    { type: "tool_result", content: `START${"x".repeat(9_000)}total: 41,250 dollars` },
  ]),
  row({
    type: "attachment",
    attachment: { type: "queued_command", prompt: "and the barge as well" },
  }),
  said("assistant", [{ type: "text", text: "The crane is 41,250 dollars." }]),
  '{"type":"assistant","message":{"content":"cut sho',
].join("\n");
const transcript = (dir: string) => {
  const path = join(dir, "t.jsonl");
  writeFileSync(path, TRANSCRIPT);
  return path;
};

describe("the record", () => {
  const record = buildWorkRecord(TRANSCRIPT)!;

  test("holds everything said and done since the last compaction, in order", () => {
    const order = [
      "price the harbour crane",
      "Looking now.",
      "command: quote --crane 7\n--long",
      "START",
      "total: 41,250 dollars",
      "received while working\nand the barge as well",
      "The crane is 41,250 dollars.",
      "THE-OPENING-SUMMARY",
    ].map((s) => record.indexOf(s));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("leaves out what came before it and the CLI's own rows, and cuts only a long result's middle", () => {
    expect(record).not.toContain("BEFORE-THE-LAST-COMPACTION");
    expect(record).not.toContain("caveat");
    expect(record).not.toContain("the CLI's environment");
    expect(record).not.toContain("command-name");
    expect(record).toContain("characters not kept");
    expect(record.length).toBeLessThan(6_000);
  });

  test("is not written when nothing was said", () => {
    expect(buildWorkRecord("")).toBeNull();
    expect(buildWorkRecord(said("user", "<command-name>/compact</command-name>"))).toBeNull();
  });
});

describe("the file", () => {
  test("is the owner's alone, and records past their time go", () => {
    const dir = sandbox();
    const old = join(dir, WORK_RECORD_DIR, "2026-01-02-0304.md");
    mkdirSync(join(dir, WORK_RECORD_DIR));
    writeFileSync(old, "old");
    const now = new Date();
    const then = new Date(now.getTime() - (WORK_RECORD_KEEP_DAYS + 1) * 86_400_000);
    utimesSync(old, then, then);
    const path = writeWorkRecord({ transcriptPath: transcript(dir), dir, now })!;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(old)).toBe(false);
    expect(workRecords(dir).map((r) => r.path)).toEqual([path]);
  });

  test("is not taken into recall, which has the conversation's words already", () => {
    const dir = sandbox();
    writeWorkRecord({ transcriptPath: transcript(dir), dir });
    writeFileSync(join(dir, "plan.md"), "the plan");
    const found = JSON.stringify(
      walkSandboxes({
        roots: [{ dir, chatGuid: "any;-;+15550108031" }],
        exts: [...DEFAULT_ARTIFACT_EXTENSIONS],
        watermark: 0,
        cap: 50,
      }),
    );
    expect(found).toContain("plan.md");
    expect(found).not.toContain(WORK_RECORD_DIR);
  });
});

describe("the hook before a compaction", () => {
  const run = (input: object | string, env: Record<string, string>) =>
    Bun.spawnSync([process.execPath, PRE_COMPACT_HOOK_SCRIPT], {
      stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)),
      env: { ...process.env, ...env },
    });

  test("writes the record for both kinds, and prints the instructions only for the CLI's own", () => {
    for (const trigger of ["auto", "manual"]) {
      const dir = sandbox();
      const r = run({ trigger, transcript_path: transcript(dir) }, { EDMUND_SANDBOX_PATH: dir });
      expect(r.exitCode).toBe(0);
      // The harness's /compact carries the same text in the command.
      expect(r.stdout.toString().trim()).toBe(trigger === "auto" ? COMPACT_INSTRUCTIONS : "");
      expect(workRecords(dir)).toHaveLength(1);
    }
  });

  test("never costs the compaction its instructions, whatever is wrong", () => {
    for (const input of ["", "not json", { trigger: "auto", transcript_path: "/nowhere.jsonl" }]) {
      const r = run(input, { EDMUND_SANDBOX_PATH: sandbox() });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString().trim()).toBe(COMPACT_INSTRUCTIONS);
    }
  });
});

describe("what the model is told", () => {
  const dir = sandbox();
  const path = writeWorkRecord({ transcriptPath: transcript(dir), dir })!;

  test("the file, for a conversation with file tools; the search, for one without; a guest, nothing", () => {
    const full = recordNote({ EDMUND_SANDBOX_PATH: dir, EDMUND_HOST_ACCESS: "full" })!;
    expect(full).toContain(path);
    const boxed = recordNote({ EDMUND_SANDBOX_PATH: dir, EDMUND_HOST_ACCESS: "sandboxed" })!;
    expect(boxed).toContain("`search_work_record`");
    expect(boxed).not.toContain(path);
    expect(recordNote({ EDMUND_SANDBOX_PATH: dir, EDMUND_SESSION_TIER: "keyed-guest" })).toBeNull();
    expect(recordNote({ EDMUND_SANDBOX_PATH: sandbox() })).toBeNull();
    expect(recordNote({})).toBeNull();
  });

  test("the hook after a compaction says it", () => {
    const r = Bun.spawnSync([process.execPath, POST_COMPACT_NOTES_SCRIPT], {
      env: {
        ...process.env,
        EDMUND_SESSION_KEY: "imessage:dm:+15550108031",
        EDMUND_DATA_DIR: join(root, "data"),
        EDMUND_SANDBOX_PATH: dir,
        EDMUND_HOST_ACCESS: "full",
      },
    });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout.toString()) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(out.hookSpecificOutput.additionalContext).toContain(path);
  });

  test("the search finds words said near each other, and only in this conversation's records", async () => {
    expect(searchWorkRecords(dir, "crane 41,250")[0]?.text).toContain("41,250 dollars");
    expect(searchWorkRecords(dir, "lighthouse")).toEqual([]);
    const [tool] = workRecordTools({ sandboxPath: dir } as ToolContext);
    const hit = await tool!.handler({ query: "barge" });
    expect((hit.content[0] as { text: string }).text).toContain("and the barge as well");
    const [other] = workRecordTools({ sandboxPath: sandbox() } as ToolContext);
    const miss = await other!.handler({ query: "barge" });
    expect((miss.content[0] as { text: string }).text).toContain("Nothing in the record");
  });

  test("the records are where a file listing does not look", () => {
    expect(WORK_RECORD_DIR).toStartWith(".");
    expect(readdirSync(dir)).toContain(WORK_RECORD_DIR);
    expect(readFileSync(path, "utf8")).toContain("a record, not a request");
  });
});
