/**
 * The runner used to log "persona edit detected → cold-spawn this turn" and
 * "fresh session id", then resume the stored session anyway: every one of 636
 * logged events resumed or reused a warm worker. The resume was the right
 * behaviour (the CLI rebuilds the system prompt on every process start, so the
 * edit arrives either way and the conversation survives); the log was wrong.
 * Every resume now goes through resumeIdFor, so "fresh" can only be logged
 * when a fresh session is what actually starts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resumeIdFor } from "../src/claude/runner.ts";

describe("which session a turn resumes", () => {
  test("a stored session is resumed", () => {
    expect(resumeIdFor({ claudeSessionId: "abc" }, false)).toBe("abc");
  });

  test("a fresh session is started only when one is asked for", () => {
    expect(resumeIdFor({ claudeSessionId: "abc" }, true)).toBeNull();
  });

  test("nothing stored means a new session", () => {
    expect(resumeIdFor(null, false)).toBeNull();
    expect(resumeIdFor({ claudeSessionId: null }, false)).toBeNull();
  });
});

describe("a run in a session of its own (a fresh scheduled job)", () => {
  test("never resumes the conversation's session", () => {
    expect(resumeIdFor({ claudeSessionId: "abc" }, false, true)).toBeNull();
  });

  test("touches none of the conversation's model state", () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");
    const claude = read("src/claude/runner.ts");
    // Never the pool: the conversation's warm worker is neither taken nor replaced.
    expect(claude).toContain("const pool = own ? null : getPool(config);");
    // Nothing kept for the conversation: the subject snapshot, the browser
    // choice, the persona stamp, and the error and compaction records.
    expect(claude).toMatch(/const subject = own\s*\? null/);
    expect(claude).toContain("let needsBrowser = own ? browserWanted : stickyBrowser(");
    expect(claude).toContain(
      "if (!own && existing && existing.systemPromptHash !== currentFingerprint)",
    );
    expect(claude).toContain("if (input.signal?.aborted || own) return cold;");
    expect(claude).toContain("const onCompaction = own ? undefined : compactionStamper(");
    const codex = read("src/codex/runner.ts");
    expect(codex).toContain("const existing = own ? null : store.getSession(input.sessionKey);");
    expect(codex).toContain("if (own) return result;");
    // And runModel returns before it stores or marks anything.
    const model = read("src/model/runner.ts");
    const ret = model.indexOf("if (own) return { ...result, backend };");
    expect(ret).toBeGreaterThan(0);
    expect(ret).toBeLessThan(
      model.indexOf("store.setModelSession(rawInput.sessionKey, result.claudeSessionId"),
    );
    expect(ret).toBeLessThan(model.indexOf("result = await dropRefusedThread("));
    // A change of CLI is the conversation's to make, not this run's: it only
    // reads what would happen, is shown nothing a set-aside thread missed,
    // and settles none of it.
    expect(model).toMatch(
      /= own\s*\? sessionTransition\(rawInput\.sessionKey, config, store\)\s*: await enterModelThread\(/,
    );
    expect(model).toContain("if (input.ownSession === true) return none;");
    expect(ret).toBeLessThan(model.indexOf("settleWhatThreadMissed(store, rawInput.sessionKey"));
  });
});
