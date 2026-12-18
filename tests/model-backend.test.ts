import { describe, expect, test } from "bun:test";
import { backendForModel } from "../src/model/backend.ts";
import { shouldReanchorCodex } from "../src/model/runner.ts";
import { planThread } from "../src/model/thread-park.ts";

describe("model backend routing", () => {
  test.each([
    "gpt-5.6",
    "GPT-5.6-luna",
    "chatgpt-latest",
    "o1",
    "o3-mini",
    "o9-preview",
    "codex-mini-latest",
  ])("routes %s through Codex CLI", (model) => {
    expect(backendForModel(model)).toBe("codex");
  });

  test.each(["claude-opus-4-8[1m]", "claude-sonnet-5", "haiku", "company-alias"])(
    "keeps %s on Claude Code for backward compatibility",
    (model) => {
      expect(backendForModel(model)).toBe("claude");
    },
  );
});

describe("provider thread isolation", () => {
  // Neither CLI can read the other's thread, so a turn is never handed the
  // other one's id. What a switch does with the outgoing thread is in
  // tests/thread-park.test.ts.
  const none = { maxParkedMs: 0, canCarry: () => false };
  const row = (sessionId: string | null, backend: "claude" | "codex" | null) => ({
    sessionId,
    backend,
    promptHash: null,
    modelThreads: null,
  });

  test("preserves a native thread when the provider does not change", () => {
    expect(planThread(row("codex-thread", "codex"), "codex", 1, none)).toMatchObject({
      sessionId: "codex-thread",
      priorBackend: "codex",
      switched: false,
      write: null,
    });
    expect(planThread(row("claude-thread", "claude"), "claude", 1, none)).toMatchObject({
      sessionId: "claude-thread",
      priorBackend: "claude",
      switched: false,
    });
  });

  test("never hands one provider the other's id, in either direction", () => {
    expect(planThread(row("claude-thread", "claude"), "codex", 1, none)).toMatchObject({
      sessionId: null,
      priorBackend: "claude",
      switched: true,
    });
    expect(planThread(row("codex-thread", "codex"), "claude", 1, none)).toMatchObject({
      sessionId: null,
      priorBackend: "codex",
      switched: true,
    });
  });

  test("treats untagged legacy ids as Claude, never as Codex", () => {
    expect(planThread(row("legacy-claude-id", null), "codex", 1, none)).toMatchObject({
      sessionId: null,
      priorBackend: "claude",
      switched: true,
    });
  });
});

describe("Codex context bound", () => {
  const compact = { enabled: true, threshold_tokens: 200_000 };

  test("re-anchors any Codex invocation at the measured threshold", () => {
    expect(
      shouldReanchorCodex(
        {
          ok: true,
          backend: "codex",
          reply: "done",
          claudeSessionId: "codex-thread",
          contextTokens: 200_000,
        },
        compact,
      ),
    ).toBeTrue();
  });

  test("never re-anchors Claude or a disabled policy", () => {
    const result = {
      ok: true as const,
      backend: "claude" as const,
      reply: "done",
      claudeSessionId: "claude-thread",
      contextTokens: 250_000,
    };
    expect(shouldReanchorCodex(result, compact)).toBeFalse();
    expect(
      shouldReanchorCodex(
        { ...result, backend: "codex" },
        { enabled: false, threshold_tokens: 200_000 },
      ),
    ).toBeFalse();
  });
});
