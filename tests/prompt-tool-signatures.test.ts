/**
 * Where the harness tells the model how to call a tool, it names arguments
 * the tool has.
 *
 * The system prompt lists the tools as `name(arg, arg?)`. Nothing held that
 * list to the tools' schemas, and by 2026-11-25 four entries had drifted:
 * `react(target_msg_guid, reaction)` (the field is `target_guid`),
 * `message_contact(handle, text)`, `generate_audio(prompt, …)` and
 * `generate_video(…, image?)`. A misnamed required argument costs a failed
 * call and a retry (17 `message_contact` calls in a month). A misnamed
 * optional one was dropped without a word, and the tool did something else:
 * ten reactions lost the id they named and went to the newest message.
 *
 * This reads every signature written in backticks in the source and in the
 * tracked skills, which are prompt text too, and checks each argument against
 * the schema of the tool with that name.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Glob } from "bun";
import { z } from "zod";
import { ConfigSchema } from "../src/config/config.ts";
import { assembleCoreTools } from "../src/mcp/server.ts";

const ROOT = join(import.meta.dir, "..");

/** Every core tool, as an operator's conversation has them. */
function coreTools() {
  const config = ConfigSchema.parse({
    security: { operator_handles: ["+15559990000"] },
    self: { handles: [] },
    allowlist: { dm: ["+15559990000"], groups: [] },
    identity: {},
    // Some tools are there only with the website on.
    webchat: { enabled: true },
  });
  config.paths.data_dir = tmpdir();
  return assembleCoreTools({
    config,
    cron: null,
    chatDb: null,
    contacts: null,
    sessionKey: "imessage:dm:+15559990000",
    chatGuids: [],
    sandboxPath: tmpdir(),
    dataDir: tmpdir(),
    bgJobs: null,
    guestTier: null,
    // Some tools are registered by tier: without one, their signatures in
    // the prompt would be skipped as names this test does not know.
    sessionTier: "operator",
  } as never);
}

/** Every core tool's argument names; null where the input is not one plain object. */
function toolArguments(): Map<string, string[] | null> {
  const out = new Map<string, string[] | null>();
  for (const tool of coreTools()) {
    // biome-ignore lint/suspicious/noExplicitAny: a zod definition's fields depend on its type
    let def: any = (tool.inputSchema as z.ZodTypeAny)._zod.def;
    // .transform() wraps the object in a pipe; .refine() leaves it as it is.
    while (def?.type === "pipe") def = def.in?._zod.def;
    out.set(tool.name, def?.type === "object" && def.shape ? Object.keys(def.shape) : null);
  }
  return out;
}

const SIGNATURE = /`([a-z][a-z0-9_]+)\(([^`()]*)\)`/g;

// A template literal escapes both backticks. Scan the example as the
// model sees it, including the closing backtick after the arguments.
function signaturesIn(source: string) {
  return source.replaceAll("\\`", "`").matchAll(SIGNATURE);
}

/**
 * The argument names a written signature claims. A quoted value
 * (`read_skill("video")`) and `...` name nothing. `{a, b?}` is read as its
 * fields, `async:true` and `id: "x"` as the name before the colon.
 */
function namedArguments(list: string): string[] {
  return list
    .replace(/[{}]/g, "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && part !== "..." && !/^\\?["'`$]/.test(part))
    .map((part) =>
      part
        .split(/[:=]/)[0]!
        .trim()
        .replace(/(\?|\[\])+$/, ""),
    )
    .filter((name) => /^[a-z_][a-z0-9_]*$/i.test(name));
}

type Written = { file: string; tool: string; signature: string; unknown: string[] };

/** Source files, and the skills in the repository: a private skill is not this test's to judge. */
function promptFiles(): string[] {
  const files: string[] = [];
  for (const dir of ["src", "integrations"]) {
    for (const path of new Glob("**/*.ts").scanSync({ cwd: join(ROOT, dir), absolute: true })) {
      if (!path.includes("/node_modules/") && !path.includes("/test/")) files.push(path);
    }
  }
  const tracked = Bun.spawnSync(["git", "ls-files", "skills/**/*.md"], { cwd: ROOT });
  for (const line of tracked.stdout.toString().split("\n")) {
    if (line.trim()) files.push(join(ROOT, line.trim()));
  }
  return files;
}

function writtenSignatures(args: Map<string, string[] | null>): Written[] {
  const found: Written[] = [];
  for (const path of promptFiles()) {
    for (const m of signaturesIn(readFileSync(path, "utf8"))) {
      const shape = args.get(m[1]!);
      if (!shape) continue;
      found.push({
        file: relative(ROOT, path),
        tool: m[1]!,
        signature: m[0],
        unknown: namedArguments(m[2]!).filter((name) => !shape.includes(name)),
      });
    }
  }
  return found;
}

/** A word shaped like a tool's name, in any of the ways one is written. */
const NAMELIKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
/** Two values of a status, which are names of nothing. */
const OTHER_WORDS = new Set(["subject_lines", "needs_approval"]);

describe("a tool named in another tool's description", () => {
  // `list_agents` stayed in one after the tool was gone. It had no backticks
  // and no arguments, so the check below could not see it.
  test("exists", () => {
    const tools = coreTools();
    expect(tools.map((t) => t.name)).toContain("tasks");
    const known = new Set([...tools.map((t) => t.name), ...OTHER_WORDS]);
    const read = tools.map((t) => {
      const schema = JSON.stringify(
        z.toJSONSchema(t.inputSchema as z.ZodTypeAny, { unrepresentable: "any", io: "input" }),
      );
      // Its fields and their values, wherever they are spoken of.
      for (const m of schema.matchAll(/"([a-z][a-z0-9_]*)"/g)) known.add(m[1]!);
      return { name: t.name, words: `${t.description} ${schema}`.match(NAMELIKE) ?? [] };
    });
    const gone = read.flatMap(({ name, words }) =>
      words.filter((w) => !known.has(w)).map((w) => `${name}: ${w}`),
    );
    expect(gone).toEqual([]);
    expect(read.flatMap((r) => r.words).length).toBeGreaterThan(200);
  });
});

describe("a tool signature written for the model", () => {
  const args = toolArguments();
  const written = writtenSignatures(args);

  test("names only arguments the tool has", () => {
    const wrong = written
      .filter((w) => w.unknown.length > 0)
      .map((w) => `${w.file}: ${w.signature} has no ${w.unknown.join(", ")}`);
    expect(wrong).toEqual([]);
  });

  // The check above passes on nothing: hold it to what it has to have read.
  test("is found where the system prompt lists the tools", () => {
    expect(args.size).toBeGreaterThan(60);
    expect(written.length).toBeGreaterThan(60);
    const inPrompt = written.filter((w) => w.file === "src/model/system-prompt.ts");
    const byTool = new Map(inPrompt.map((w) => [w.tool, w.signature]));
    expect(byTool.get("react")).toBe("`react(reaction, target?, target_guid?)`");
    expect(byTool.has("message_contact")).toBe(true);
    expect(byTool.has("generate_video")).toBe(true);
    expect(byTool.get("connect_mcp")).toBe("`connect_mcp(url, name?)`");
    expect(written.some((w) => w.file.startsWith("skills/"))).toBe(true);
  });

  test("also checks examples inside template literals", () => {
    const [example] = signaturesIn("call \\`send_attachment(file_path, caption?)\\`");
    expect(example?.[1]).toBe("send_attachment");
    expect(namedArguments(example?.[2] ?? "")).toEqual(["file_path", "caption"]);
  });

  test("is read for its argument names, whatever the notation", () => {
    expect(namedArguments("reaction, target?, target_guid?")).toEqual([
      "reaction",
      "target",
      "target_guid",
    ]);
    expect(namedArguments("url, selectors[], async:true")).toEqual(["url", "selectors", "async"]);
    expect(namedArguments("{enabled, active_hours?}")).toEqual(["enabled", "active_hours"]);
    expect(namedArguments('id: "agent_1"')).toEqual(["id"]);
    expect(namedArguments('"AGENTS.md"|"SOUL.md"')).toEqual([]);
    expect(namedArguments("task, role?, ...")).toEqual(["task", "role"]);
    expect(namedArguments("")).toEqual([]);
  });
});
