/**
 * Messages to a running sub-agent (agents/inbox.ts): posted, peeked without
 * being taken, taken once and in order, and turned into the prompt that
 * carries the agent's conversation on.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followUpPrompt, peekInbox, postToAgent, takeInbox } from "../src/agents/inbox.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-inbox-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the inbox", () => {
  test("is empty before anything is posted", () => {
    expect(peekInbox(dir)).toEqual([]);
    expect(takeInbox(dir)).toEqual([]);
  });

  test("peek leaves messages; take returns them once, oldest first", () => {
    postToAgent(dir, "use the blue palette", { nowMs: 1 });
    postToAgent(dir, "stop, wrong subject", { interrupt: true, nowMs: 2 });
    expect(peekInbox(dir).map((m) => m.text)).toEqual([
      "use the blue palette",
      "stop, wrong subject",
    ]);
    const taken = takeInbox(dir);
    expect(taken).toEqual([
      { text: "use the blue palette", interrupt: false, atMs: 1 },
      { text: "stop, wrong subject", interrupt: true, atMs: 2 },
    ]);
    expect(takeInbox(dir)).toEqual([]);
    expect(existsSync(join(dir, "inbox.jsonl"))).toBe(false);
  });

  test("a torn or empty line is skipped, not fatal", () => {
    postToAgent(dir, "first");
    appendFileSync(join(dir, "inbox.jsonl"), '{"text": "half\n\n{"text":"   "}\n');
    postToAgent(dir, "second");
    expect(takeInbox(dir).map((m) => m.text)).toEqual(["first", "second"]);
  });

  test("a message posted after a take waits for the next one", () => {
    postToAgent(dir, "one");
    expect(takeInbox(dir)).toHaveLength(1);
    postToAgent(dir, "two");
    expect(takeInbox(dir).map((m) => m.text)).toEqual(["two"]);
  });
});

describe("the follow-up prompt", () => {
  test("carries every message and says to carry on", () => {
    const prompt = followUpPrompt([
      { text: " more context ", interrupt: false, atMs: 0 },
      { text: "and a nudge", interrupt: true, atMs: 0 },
    ]);
    expect(prompt).toContain("more context\n\nand a nudge");
    expect(prompt).toContain("carry on");
    expect(prompt).toContain("final message is still your report");
  });
});
