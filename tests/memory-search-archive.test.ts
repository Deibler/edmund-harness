/**
 * The archiver moves old bullets out of a person's file and leaves a pointer
 * to the archive. That pointer said the archive was "searchable via
 * memory_search", and memory_search never read archives: by 2026-12-05,
 * 65 pointers in 23 files named a tool that could not find what they pointed
 * at, and the archives held 3.0 MB against 1.5 MB live.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPersonaFiles } from "../src/mcp/tools/memory.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("what memory_search reads", () => {
  test("a person's archive as well as their live file", () => {
    dir = mkdtempSync(join(tmpdir(), "memsearch-"));
    mkdirSync(join(dir, "people", "archive"), { recursive: true });
    writeFileSync(
      join(dir, "people", "15550100000.md"),
      "# Pat\n\n- 2026-11-01: Training for a marathon.",
    );
    writeFileSync(
      join(dir, "people", "archive", "15550100000.md"),
      "# Pat (archive)\n\n- 2026-03-02: Rescued a greyhound called Biscuit.",
    );
    writeFileSync(join(dir, "people", "15550100000.md.bak"), "stale copy");

    const sources = loadPersonaFiles(dir).map((f) => f.source);
    expect(sources).toEqual(["people/15550100000.md", "people/archive/15550100000.md"]);
    expect(loadPersonaFiles(dir).find((f) => f.source.includes("archive"))?.text).toContain(
      "Biscuit",
    );
  });
});
