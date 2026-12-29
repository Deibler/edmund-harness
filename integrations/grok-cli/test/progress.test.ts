/**
 * A Grok agent's progress in plain words: which streamed events become steps,
 * how they are kept in the agent's folder, and the report grok_progress gives.
 * The events are shaped like the CLI's stream-json (docs: 14-headless-mode).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GrokStep,
  describeStep,
  progressPath,
  progressReport,
  readSteps,
  recordStep,
} from "../src/progress.ts";

const root = mkdtempSync(join(tmpdir(), "grok-progress-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const T = 1_796_747_364_635;
const started = (tool_call: Record<string, unknown>) => ({
  type: "tool_call",
  subtype: "started",
  tool_call: { ...tool_call, startedAtMs: String(T) },
  timestamp_ms: T,
});

describe("which events are steps", () => {
  test("a file read, a command and an image edit, in words", () => {
    expect(
      describeStep(started({ readToolCall: { args: { path: "/a/b/DSC_3900.jpeg" } } })),
    ).toEqual({ at: T, what: "reading DSC_3900.jpeg" });
    expect(
      describeStep(
        started({ shellToolCall: { args: { command: "python3 - << 'PY'\nimport PIL\nPY" } } }),
      )?.what,
    ).toBe("running a command: python3 - << 'PY'");
    expect(
      describeStep(
        started({
          function: {
            name: "image_edit",
            arguments: JSON.stringify({ prompt: "Add a tan cowboy hat" }),
          },
        }),
      )?.what,
    ).toBe("editing an image: Add a tan cowboy hat");
  });

  test("a tool Grok has no words for reads by its name; its own tool lookups are left out", () => {
    expect(describeStep(started({ function: { name: "x_search", arguments: "{}" } }))?.what).toBe(
      "using x_search",
    );
    expect(describeStep(started({ grepToolCall: { args: { path: "/r/src" } } }))?.what).toBe(
      "grep src",
    );
    expect(
      describeStep(started({ function: { name: "search_tool", arguments: '{"query":"x"}' } })),
    ).toBeNull();
  });

  test("a generated image is a step with its file; thinking and other completions are not", () => {
    const made = describeStep({
      type: "tool_call",
      subtype: "completed",
      timestamp_ms: T,
      tool_call: { function: { name: "image_gen", result: { success: { path: "/g/hat.jpg" } } } },
    });
    expect(made).toEqual({ at: T, what: "made hat.jpg", file: "/g/hat.jpg" });
    expect(
      describeStep({
        type: "tool_call",
        subtype: "completed",
        tool_call: { readToolCall: { result: { success: {} } } },
      }),
    ).toBeNull();
    expect(describeStep({ type: "thinking", subtype: "delta" })).toBeNull();
    expect(describeStep(null)).toBeNull();
  });

  test("what it says, clipped to one line", () => {
    const step = describeStep(
      { type: "assistant", message: { content: [{ type: "text", text: "Checking\nthe photo" }] } },
      42,
    );
    expect(step).toEqual({ at: 42, what: 'said: "Checking the photo"' });
  });
});

describe("kept in the agent's folder", () => {
  test("recorded steps read back in order, past a torn line", () => {
    const dir = join(root, "a1");
    rmSync(dir, { recursive: true, force: true });
    expect(readSteps(dir)).toEqual([]);
    // A folder that does not exist yet: the note is dropped, the run carries on.
    recordStep(dir, { at: 1, what: "lost" });
    mkdirSync(dir, { recursive: true });
    recordStep(dir, { at: 1, what: "reading a.jpg" });
    appendFileSync(progressPath(dir), '{"at":2,"wha');
    appendFileSync(progressPath(dir), "\n");
    recordStep(dir, { at: 3, what: "made b.jpg", file: "/g/b.jpg" });
    expect(readSteps(dir).map((s) => s.what)).toEqual(["reading a.jpg", "made b.jpg"]);
  });
});

describe("the report", () => {
  const now = T + 5 * 60_000;
  const steps: GrokStep[] = [
    { at: T, what: "reading DSC_3900.jpeg" },
    { at: T + 20_000, what: "editing an image: Add a hat" },
    { at: T + 60_000, what: "made hat.jpg", file: "/g/hat.jpg" },
    { at: T + 4 * 60_000, what: "running a command: python3" },
  ];

  test("a running agent: how long, its steps, what it has made, and to tell the person", () => {
    const r = progressReport({
      id: "ag1",
      status: "running",
      startedAt: T,
      finishedAt: null,
      steps,
      now,
    });
    expect(r).toContain("ag1 is working, 5 min in: 4 steps so far, the last 1 min ago.");
    expect(r).toContain("editing an image: Add a hat");
    expect(r).toContain("Made so far");
    expect(r).toContain("/g/hat.jpg");
    expect(r).toContain("Tell the person");
  });

  test("only the latest steps of a long run", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ at: T + i, what: `step ${i}` }));
    const r = progressReport({
      id: "ag1",
      status: "running",
      startedAt: T,
      finishedAt: null,
      steps: many,
      now,
    });
    expect(r).toContain("Latest steps:");
    expect(r).toContain("step 19");
    expect(r).not.toContain("step 11\n");
    expect(r).not.toContain("step 3");
  });

  test("not started yet, and finished", () => {
    expect(
      progressReport({
        id: "ag1",
        status: "pending",
        startedAt: T,
        finishedAt: null,
        steps: [],
        now: T,
      }),
    ).toContain("starting up, under a minute in; no steps yet");
    const done = progressReport({
      id: "ag1",
      status: "done",
      startedAt: T,
      finishedAt: T + 2 * 60_000,
      steps,
      now,
    });
    expect(done).toContain(
      "ag1 finished (done) 3 min ago, after 4 steps. Its report came to you when it finished.",
    );
    expect(done).not.toContain("Made so far");
    expect(done).not.toContain("Tell the person");
  });
});
