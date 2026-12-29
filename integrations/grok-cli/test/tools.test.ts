/**
 * The Grok CLI integration's surface: the tools its manifest promises, its
 * agent engine, and the refusals that keep one chat's Grok work its own.
 * Nothing here runs the real CLI.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "../../../src/agents/job-store.ts";
import { AgentStore } from "../../../src/agents/store.ts";
import type { Config } from "../../../src/config/config.ts";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolResult } from "../../../src/mcp/tools/types.ts";
import { agentEngine } from "../engine.ts";
import { NO_SHELL, grokBrief } from "../src/cli.ts";
import { THREAD_TTL_MS, ownsThread, rememberThread } from "../src/threads.ts";
import { ENGINE, grokCliTools } from "../tools.ts";

const root = mkdtempSync(join(tmpdir(), "grok-tools-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ME = "imessage:dm:+15550109001";
const OTHER = "imessage:dm:+15550109002";
const sandboxPath = join(root, "sandbox", "dm_1");
mkdirSync(sandboxPath, { recursive: true });

function config(section: Record<string, unknown>): Config {
  return { grok_cli: section } as unknown as Config;
}

function tools(section: Record<string, unknown>, dataDir = join(root, "data")) {
  const ctx = {
    config: config(section),
    sessionKey: ME,
    sandboxPath,
    dataDir,
  } as unknown as ToolContext;
  return Object.fromEntries(grokCliTools(ctx).map((t) => [t.name, t]));
}

const textOf = (r: ToolResult) =>
  r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("the tool surface", () => {
  test("every tool the manifest promises exists, and nothing else", () => {
    const manifest = readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8");
    const promised = [...manifest.matchAll(/^\s+- (grok_[a-z_]+)$/gm)].map((m) => m[1]).sort();
    expect(promised).toEqual(["grok_agent", "grok_ask", "grok_message", "grok_progress"]);
    expect(Object.keys(tools({})).sort()).toEqual(promised as string[]);
  });

  test("switched off in config, it contributes no tools", () => {
    expect(Object.keys(tools({ enabled: false }))).toEqual([]);
  });

  test("the engine's name is the integration's name", () => {
    const manifest = readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8");
    expect(manifest).toMatch(new RegExp(`^name: ${ENGINE}$`, "m"));
    expect(manifest).toMatch(/^agent_engine:\n\s+file: engine\.ts\n\s+export_name: agentEngine$/m);
  });
});

describe("the agent engine", () => {
  test("is a problem when switched off or when the CLI is missing", () => {
    expect(agentEngine.problem(config({ enabled: false }))).toContain("switched off");
    expect(agentEngine.problem(config({ bin: join(root, "no-grok") }))).toContain("not found");
    expect(agentEngine.problem(config({ bin: process.execPath }))).toBeNull();
    expect(agentEngine.maxConcurrent(config({}))).toBe(3);
    expect(agentEngine.maxConcurrent(config({ max_concurrent: 5 }))).toBe(5);
  });

  test("a run works sandboxed in the conversation's folder, with the shell only on full host access", () => {
    const input = {
      config: config({ bin: process.execPath, max_turns: 9 }),
      agentSandbox: join(sandboxPath, "agents", "a1"),
      workspace: sandboxPath,
      brief: "the brief",
    };
    const sandboxed = agentEngine.prepareRun({ ...input, hostAccess: "sandboxed" });
    expect(sandboxed.executable).toBe(process.execPath);
    expect(sandboxed.cwd).toBe(sandboxPath);
    const args = sandboxed.args();
    const arg = (a: string[], name: string) => a[a.indexOf(name) + 1];
    expect(args).toContain("--rules=the brief");
    expect(arg(args, "--max-turns")).toBe("9");
    expect(arg(args, "--sandbox")).toBe("workspace");
    expect(arg(args, "--disallowed-tools")).toContain(NO_SHELL[0] as string);
    expect(sandboxed.args("sess-9")).toContain("sess-9");

    // Full host access gives the shell back; the folder sandbox stays.
    const full = agentEngine.prepareRun({ ...input, hostAccess: "full" }).args();
    expect(arg(full, "--sandbox")).toBe("workspace");
    expect(arg(full, "--disallowed-tools")).not.toContain(NO_SHELL[0] as string);
    expect(sandboxed.env({ PATH: "/bin", SECRET_KEY: "x" }, { A: "1" })).toMatchObject({
      PATH: "/bin",
      A: "1",
    });
    expect(sandboxed.env({ SECRET_KEY: "x" }, {}).SECRET_KEY).toBeUndefined();
    expect(sandboxed.collectFiles()).toEqual([]);
  });

  test("a media brief runs with no write tools and no sandbox, on any host access", () => {
    const brief = grokBrief({
      workspace: sandboxPath,
      referenceImages: [],
      skills: [{ name: "generation", dir: "/skills/generation", body: "" }],
    });
    for (const hostAccess of ["sandboxed", "full"] as const) {
      const args = agentEngine
        .prepareRun({
          config: config({ bin: process.execPath }),
          agentSandbox: join(sandboxPath, "agents", "a2"),
          workspace: sandboxPath,
          brief,
          hostAccess,
        })
        .args();
      expect(args[args.indexOf("--sandbox") + 1]).toBe("off");
      expect(args).toContain("--tools");
      expect(args[args.indexOf("--disallowed-tools") + 1]).toContain("write");
    }
  });

  test("a missing executable fails the run's preparation, which the runner reports", () => {
    expect(() =>
      agentEngine.prepareRun({
        config: config({ bin: join(root, "no-grok") }),
        agentSandbox: sandboxPath,
        workspace: sandboxPath,
        brief: "b",
        hostAccess: "full",
      }),
    ).toThrow("not found");
  });
});

describe("one chat's Grok work stays its own", () => {
  const dataDir = join(root, "data-own");
  const store = new AgentStore(dataDir);
  afterAll(() => store.close());

  function agent(parentSessionKey: string, engine: string, cliSessionId?: string) {
    const dir = join(sandboxPath, "agents", `${parentSessionKey.slice(-4)}-${engine}`);
    mkdirSync(dir, { recursive: true });
    return store.create(
      {
        parentSessionKey,
        task: "t",
        engine,
        teamId: new JobStore(store).create({ sessionKey: parentSessionKey, title: "t" }).id,
        ...(cliSessionId ? { continueSession: cliSessionId } : {}),
      },
      { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
    );
  }

  test("another chat's agent, or a model agent, cannot be messaged", async () => {
    const t = tools({ bin: process.execPath }, dataDir);
    const theirs = agent(OTHER, ENGINE);
    const mine = agent(ME, "model");
    const r1 = await t.grok_message?.handler({ agent_id: theirs.id, message: "hi" });
    expect(r1?.isError).toBe(true);
    expect(textOf(r1 as ToolResult)).toContain("no agent");
    const r2 = await t.grok_message?.handler({ agent_id: mine.id, message: "hi" });
    expect(r2?.isError).toBe(true);
    expect(textOf(r2 as ToolResult)).toContain("not a Grok agent");
  });

  test("a running agent gets the message in its channel", async () => {
    const t = tools({ bin: process.execPath }, dataDir);
    const mine = agent(ME, ENGINE);
    const r = await t.grok_message?.handler({ agent_id: mine.id, message: "use blue" });
    expect(r?.isError).toBeUndefined();
    expect(textOf(r as ToolResult)).toContain("Queued");
    expect(new JobStore(store).posts(mine.teamId!)).toMatchObject([
      { author: "edmund", to: mine.id, kind: "message", body: { text: "use blue" }, urgent: false },
    ]);
  });

  test("a finished agent with no conversation cannot be carried on", async () => {
    const t = tools({ bin: process.execPath }, dataDir);
    const ended = agent(ME, ENGINE);
    store.finishIfActive(ended.id, "failed", 1, "boom");
    const r = await t.grok_message?.handler({ agent_id: ended.id, message: "again" });
    expect(r?.isError).toBe(true);
    expect(textOf(r as ToolResult)).toContain("nothing to carry on");
  });

  test("progress is this chat's own, and reads the steps the engine noted", async () => {
    const t = tools({ bin: process.execPath }, dataDir);
    const theirs = agent(OTHER, ENGINE);
    const r1 = await t.grok_progress?.handler({ agent_id: theirs.id });
    expect(r1?.isError).toBe(true);
    expect(textOf(r1 as ToolResult)).toContain("no agent");

    const mine = agent(ME, ENGINE);
    const run = agentEngine.prepareRun({
      config: config({ bin: process.execPath }),
      agentSandbox: mine.sandboxPath,
      workspace: sandboxPath,
      brief: "b",
      hostAccess: "full",
    });
    run.observe({
      type: "tool_call",
      subtype: "started",
      tool_call: { readToolCall: { args: { path: "/p/photo.jpg" } } },
    });
    run.observe({ type: "thinking", subtype: "delta" });
    const r2 = await t.grok_progress?.handler({ agent_id: mine.id });
    expect(r2?.isError).toBeUndefined();
    expect(textOf(r2 as ToolResult)).toContain("reading photo.jpg");
    expect(textOf(r2 as ToolResult)).toContain("1 steps so far");
  });

  test("an ask cannot carry on another chat's thread", async () => {
    const t = tools({ bin: process.execPath }, dataDir);
    rememberThread(dataDir, OTHER, "their-thread");
    const r = await t.grok_ask?.handler({ message: "what did they say?", thread: "their-thread" });
    expect(r?.isError).toBe(true);
    expect(textOf(r as ToolResult)).toContain("no Grok thread");
  });
});

describe("thread ownership", () => {
  const dataDir = join(root, "data-threads");

  test("a thread belongs to the chat that started it, and cannot be taken", () => {
    rememberThread(dataDir, ME, "t1", 1_000);
    expect(ownsThread(dataDir, ME, "t1", 2_000)).toBe(true);
    expect(ownsThread(dataDir, OTHER, "t1", 2_000)).toBe(false);
    rememberThread(dataDir, OTHER, "t1", 3_000);
    expect(ownsThread(dataDir, OTHER, "t1", 4_000)).toBe(false);
    expect(ownsThread(dataDir, ME, "t1", 4_000)).toBe(true);
    expect(ownsThread(dataDir, ME, "nope", 4_000)).toBe(false);
  });

  test("an unused thread is forgotten after its time", () => {
    rememberThread(dataDir, ME, "old", 0);
    expect(ownsThread(dataDir, ME, "old", THREAD_TTL_MS - 1)).toBe(true);
    expect(ownsThread(dataDir, ME, "old", THREAD_TTL_MS)).toBe(false);
    rememberThread(dataDir, OTHER, "new", THREAD_TTL_MS + 1);
    rememberThread(dataDir, OTHER, "old", THREAD_TTL_MS + 2);
    expect(ownsThread(dataDir, OTHER, "old", THREAD_TTL_MS + 3)).toBe(true);
  });
});
