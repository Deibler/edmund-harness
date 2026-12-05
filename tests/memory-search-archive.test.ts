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
import { basename, join } from "node:path";
import type { ToolContext } from "../src/mcp/context.ts";
import { loadPersonaFiles } from "../src/mcp/tools/memory.ts";
import { personTools } from "../src/mcp/tools/person.ts";
import { groupFilePath } from "../src/model/persona.ts";
import { chatIdFromKey } from "../src/sessions/key.ts";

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

describe("a group's own notes", () => {
  test("memory_search in a group reads that group's file and archive, and no other group's", () => {
    dir = mkdtempSync(join(tmpdir(), "memsearch-"));
    mkdirSync(join(dir, "groups", "archive"), { recursive: true });
    writeFileSync(join(dir, "groups", "chat-one.md"), "# Climbing crew\n\n- Meets Thursdays.");
    writeFileSync(
      join(dir, "groups", "archive", "chat-one.md"),
      "# Climbing crew (archive)\n\n- 2026-04-02: Picked the name Crimp Shrimps.",
    );
    writeFileSync(join(dir, "groups", "chat-two.md"), "# Another group\n\n- Their own business.");

    const inGroup = loadPersonaFiles(dir, { groupFile: "chat-one.md" }).map((f) => f.source);
    expect(inGroup).toEqual(["groups/chat-one.md", "groups/archive/chat-one.md"]);
    expect(loadPersonaFiles(dir).map((f) => f.source)).toEqual([]);
  });

  test("read_person_file with no handle in a group returns the group's file", async () => {
    dir = mkdtempSync(join(tmpdir(), "group-read-"));
    const sessionKey = "imessage:group:any;+;chat000000000000000001";
    const ctx = { sessionKey, groupsDir: dir } as unknown as ToolContext;
    const read = personTools(ctx).find((t) => t.name === "read_person_file")!;
    const call = async () => {
      const r = await read.handler(read.inputSchema.parse({}));
      return { isError: r.isError ?? false, text: String(r.content[0]!.text) };
    };
    expect(await call()).toEqual({ isError: false, text: "(no file yet for this group)" });
    writeFileSync(
      join(dir, basename(groupFilePath(chatIdFromKey(sessionKey as never)))),
      "# Climbing crew\n\n## Who's In It\n- four regulars",
    );
    expect(await call()).toEqual({
      isError: false,
      text: "# Climbing crew\n\n## Who's In It\n- four regulars",
    });
  });
});
