/**
 * What decides whether a conversation's cache is read again or written again.
 *
 * The person's name came from whoever started the turn: a message had it, a
 * scheduled job had the number. Each change rewrote the top of the prompt and
 * everything behind it, in 56 of 63 resumes over eight days (2026-12-29). And
 * runs that end with their work paid for an hour of cache they never used.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeOneShot } from "../src/claude/one-shot.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { SHORT_CACHE_ENV, directClaudeEnv } from "../src/model/direct-env.ts";
import { LearnedNames } from "../src/sessions/learned-names.ts";

const dir = mkdtempSync(join(tmpdir(), "cache-prefix-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const source = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

const RILEY = "+15550108041";
const config = ConfigSchema.parse({
  self: { handles: [] },
  allowlist: {},
  identity: {},
  contacts: [{ name: "Riley Example", handles: [RILEY, "riley@example.com"] }],
  paths: { data_dir: dir },
});
const prompt = (sessionKey: string, senderLabel: string, senderHandle: string | null) =>
  buildRunSystemPrompt(
    {
      sessionKey,
      senderLabel,
      senderHandle,
      sandboxPath: "/tmp/sb",
      subjectText: "- a teacher",
    } as never,
    config,
  );

describe("the prompt is the conversation's, whoever starts the turn", () => {
  test("a message, a scheduled job, a recovery and a nudge get the same bytes", () => {
    const key = `imessage:dm:${RILEY}`;
    const message = prompt(key, "Riley Example", RILEY);
    expect(message).toContain("Riley Example");
    expect(prompt(key, "scheduled event", null)).toBe(message);
    expect(prompt(key, RILEY, RILEY)).toBe(message);
    expect(prompt(key, "Riley Example", "riley@example.com")).toBe(message);
  });

  test("someone in no address book is their number, or the name they were heard to have", () => {
    const stranger = "+15550108042";
    const key = `imessage:dm:${stranger}`;
    const before = prompt(key, "scheduled event", null);
    expect(before).toContain(stranger);
    expect(prompt(key, stranger, stranger)).toBe(before);
    const learned = new LearnedNames(dir);
    learned.set(stranger, "Pat", key);
    expect(prompt(key, "scheduled event", null)).toBe(prompt(key, stranger, stranger));
  });
});

describe("how long a cache is paid for", () => {
  test("a background call is billed at five minutes", async () => {
    // A stand-in CLI that answers with the setting it was started with.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "claude"),
      '#!/bin/sh\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"result\\":\\"$CLAUDE_CODE_PROMPT_CACHE_TTL\\"}"\n',
      { mode: 0o755 },
    );
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    try {
      const r = await runClaudeOneShot({
        args: ["--model", "claude-haiku-4-5"],
        input: "x",
        timeoutMs: 5_000,
      } as never);
      expect((r as { text?: string }).text).toBe("5m");
    } finally {
      process.env.PATH = was;
    }
  });

  test("so are a sub-agent and a job in a session of its own; a conversation keeps its hour", () => {
    expect(SHORT_CACHE_ENV).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
    expect(source("scripts/agent-runner.ts")).toContain("...SHORT_CACHE_ENV, ...sessionEnv");
    expect(source("src/claude/runner.ts")).toMatch(
      /if \(own\) Object\.assign\(env, SHORT_CACHE_ENV,/,
    );
    expect(directClaudeEnv()).not.toHaveProperty("CLAUDE_CODE_PROMPT_CACHE_TTL");
    expect(source("src/claude/runner.ts").match(/SHORT_CACHE_ENV/g)).toHaveLength(2);
  });
});
