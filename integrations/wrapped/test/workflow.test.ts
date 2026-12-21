import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { checkpoints } from "../src/checkpoint.ts";
import { runWorkflow } from "../src/workflow.js";

test("the director assigns work and orders one more investigation after concurrent verification", async () => {
  const log: string[] = [];
  const first = Promise.withResolvers<void>();
  const result = await runWorkflow({
    phase: (p) => log.push(p),
    agent: {
      study: async () => "whole history",
      direct: async () => ["slow", "fast"],
      investigate: async (q: string) => {
        log.push(`investigate ${q}`);
        if (q === "slow") await first.promise;
        return q;
      },
      verify: async (q: string) => {
        log.push(`verify ${q}`);
        if (q === "fast") first.resolve();
        return q;
      },
      resolve: async (_, reports: string[], more) => ({
        stop: false,
        followUp: more ? "counterexample" : null,
        order: [...reports],
      }),
      write: async (_, decision) => decision.order,
      illustrate: async () => true,
      inspect: async (story) => story,
    },
  });
  expect(result).toEqual(["slow", "fast", "counterexample"]);
  expect(log.indexOf("verify fast")).toBeLessThan(log.indexOf("verify slow"));
  expect(log.filter((l) => l === "Resolve")).toHaveLength(2);
  expect(log.slice(-3)).toEqual(["Write", "Illustrate", "Inspect"]);
});
test("a stopped director cannot produce artwork or a page", async () => {
  const forbidden = async () => {
    throw Error("unexpected");
  };
  await expect(
    runWorkflow({
      phase: () => {},
      agent: {
        study: async () => 1,
        direct: async () => [1],
        investigate: async () => 1,
        verify: async () => 1,
        resolve: async () => ({ stop: true, followUp: null }),
        write: forbidden,
        illustrate: forbidden,
        inspect: forbidden,
      },
    }),
  ).rejects.toThrow("too little");
});
test("private checkpoints bind recipient, context and inputs and ignore partial writes or rejected calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "wrapped-test-"));
  try {
    let calls = 0;
    const step = (scope: string, lead: number) =>
      checkpoints(root, scope).step(
        "branch",
        lead,
        (v) => z.number().parse(v),
        async () => ++calls,
      );
    expect(await step("first", 1)).toBe(1);
    expect(await step("first", 1)).toBe(1);
    expect(await step("second", 1)).toBe(2);
    expect(await step("second", 2)).toBe(3);
    const path = join(root, ".workflow", "branch.json");
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(readFileSync(path, "utf8")).not.toContain("second");
    writeFileSync(path, "{");
    expect(await step("second", 2)).toBe(4);
    await expect(
      checkpoints(root, "third").step("branch", 2, Number, async () => {
        throw Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(await step("third", 2)).toBe(5);
    checkpoints(root, "third").clear();
    expect(await step("third", 2)).toBe(6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
