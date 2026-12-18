import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexMcpConfigArgs } from "../src/codex/config.ts";
import {
  MIN_CODEX_CLI_VERSION,
  compareVersions,
  parseCodexVersion,
} from "../src/codex/executable.ts";
import {
  allowanceForThread,
  allowanceFromRollout,
  liveContextFromRollout,
  rolloutPathForThread,
} from "../src/codex/rollout.ts";
import {
  CODEX_NOTES_RULE,
  type CodexAgentMessage,
  buildCodexExecArgs,
  codexNotes,
  codexToolIdentifiers,
  codexTurnEffort,
  codexTurnReply,
  estimateThreadContext,
  parseCodexJsonLine,
} from "../src/codex/runner.ts";

const BASE = {
  model: "gpt-5.6",
  effort: "high" as const,
  systemPrompt: "Be Edmund.\nKeep continuity.",
  mcpConfig: '{"mcpServers":{}}',
  guest: false,
};

describe("Codex exec arguments", () => {
  test("builds an isolated persistent cold turn", () => {
    const args = buildCodexExecArgs(BASE);
    expect(args[0]).toBe("exec");
    expect(args).not.toContain("resume");
    expect(args).not.toContain("--ephemeral");
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("--ignore-rules");
    expect(args.at(-1)).toBe("-");
    expect(args.join("\n")).toContain("developer_instructions=");
    expect(args.join("\n")).toContain("Be Edmund");
  });

  test("non-guest turns get the same trust as Claude's bypassPermissions", () => {
    // The first live day ran workspace-write here; every session was confined
    // to its own sandbox directory and mirror pushes / skills failed. The two
    // CLIs must hold the same keys.
    const args = buildCodexExecArgs(BASE);
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args.join("\n")).not.toContain("sandbox_mode=");
  });

  test("resumes only a Codex thread id and keeps stdin as the prompt", () => {
    const args = buildCodexExecArgs({ ...BASE, resumeSessionId: "codex-thread-123" });
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args.at(-2)).toBe("codex-thread-123");
    expect(args.at(-1)).toBe("-");
  });

  test("uses the strict no-filesystem guest profile", () => {
    const args = buildCodexExecArgs({ ...BASE, guest: true });
    const rendered = args.join("\n");
    expect(rendered).toContain('default_permissions="edmund_guest"');
    expect(rendered).toContain('permissions.edmund_guest.filesystem={":minimal"="read"}');
    expect(rendered).toContain("permissions.edmund_guest.network.enabled=false");
    expect(rendered).not.toContain("sandbox_mode=");
    // A guest run must never get the unsandboxed bypass.
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  });

  test("a fresh thread starts with Codex's own sub-agents off", () => {
    // On gpt-6.3-astra `features.multi_agent=false` alone left the model
    // holding collaboration.spawn_agent and collaboration.send_message beside
    // the harness's tools of the same names (CLI 0.179, 2026-12-18).
    expect(buildCodexExecArgs(BASE)).toContain("--no-subagents");
    expect(buildCodexExecArgs({ ...BASE, guest: true, ephemeral: true })).toContain(
      "--no-subagents",
    );
  });

  test("a resume does not repeat the sub-agent flag, which exec resume refuses", () => {
    expect(buildCodexExecArgs({ ...BASE, resumeSessionId: "codex-thread-123" })).not.toContain(
      "--no-subagents",
    );
  });

  test("goals and the CLI's own image generator are off on fresh and resumed threads", () => {
    // The generator is free to whoever is talking; the harness's generation
    // tools are what hold each person's credits.
    for (const args of [
      buildCodexExecArgs(BASE),
      buildCodexExecArgs({ ...BASE, resumeSessionId: "codex-thread-123" }),
    ]) {
      expect(args).toContain("features.goals=false");
      expect(args).toContain("features.image_generation=false");
    }
  });

  test("sandboxed host access uses only what exec resume accepts", () => {
    // `exec resume` has no --sandbox flag: every resumed turn of a sandboxed
    // deployment ended in "unexpected argument '--sandbox' found".
    for (const resumeSessionId of [null, "codex-thread-123"]) {
      const args = buildCodexExecArgs({ ...BASE, sandboxed: true, resumeSessionId });
      expect(args).toContain('sandbox_mode="workspace-write"');
      expect(args).not.toContain("--sandbox");
      expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    }
  });

  test("maps max effort to Codex's xhigh ceiling", () => {
    const args = buildCodexExecArgs({ ...BASE, effort: "max" });
    expect(args).toContain('model_reasoning_effort="xhigh"');
  });

  test("passes an explicit model context window to Codex", () => {
    const args = buildCodexExecArgs({ ...BASE, contextWindowTokens: 272_000 });
    expect(args).toContain("model_context_window=272000");
  });
});

describe("Codex executable compatibility", () => {
  test("parses installed CLI version output", () => {
    expect(parseCodexVersion("codex-cli 0.147.0")).toEqual([0, 147, 0]);
    expect(parseCodexVersion("unexpected output")).toBeNull();
  });

  test("compares the minimum supported version numerically", () => {
    const minimum = parseCodexVersion(MIN_CODEX_CLI_VERSION)!;
    // The version the runner's flags were last checked against.
    expect(compareVersions([0, 179, 0], minimum)).toBe(0);
    expect(compareVersions([0, 147, 0], minimum)).toBeLessThan(0);
    expect(compareVersions([0, 92, 0], minimum)).toBeLessThan(0);
    expect(compareVersions([1, 0, 0], minimum)).toBeGreaterThan(0);
  });
});

describe("Codex MCP translation", () => {
  test("translates stdio servers and forwards harness env explicitly", () => {
    const [, config] = codexMcpConfigArgs(
      JSON.stringify({
        mcpServers: {
          "edmund-harness": {
            command: "/opt/homebrew/bin/bun",
            args: ["/repo/src/mcp/server.ts"],
            env: { FIXED: "value" },
          },
        },
      }),
    );
    expect(config).toContain('"edmund-harness"');
    expect(config).toContain('"command" = "/opt/homebrew/bin/bun"');
    expect(config).toContain("EDMUND_SESSION_KEY");
    expect(config).toContain("EDMUND_BRIDGE_SOCK");
    expect(config).toContain('"default_tools_approval_mode" = "approve"');
    expect(config).toContain('"required" = true');
  });

  test("pre-approves only first-party local servers", () => {
    // Exec mode cannot answer approval prompts, so `auto` cancels every
    // state-changing call — but that pre-approval is a trust decision, and
    // it stops at the server the harness itself owns.
    const [, config] = codexMcpConfigArgs(
      JSON.stringify({
        mcpServers: {
          "edmund-harness": { command: "/opt/homebrew/bin/bun", args: ["/repo/server.ts"] },
          ghost: { command: "/opt/homebrew/bin/bun", args: ["/repo/ghost.ts"] },
          "third-party": { command: "/opt/homebrew/bin/bun", args: ["/repo/third.ts"] },
        },
      }),
    );
    expect(config).toMatch(/"edmund-harness" = \{[^}]*"default_tools_approval_mode" = "approve"/);
    expect(config).toMatch(/"ghost" = \{[^}]*"default_tools_approval_mode" = "approve"/);
    expect(config).toMatch(/"ghost" = \{[^}]*"required" = true/);
    expect(config).toMatch(/"third-party" = \{[^}]*"default_tools_approval_mode" = "auto"/);
    expect(config).not.toMatch(/"third-party" = \{[^}]*"approve"/);
    expect(config).toMatch(/"third-party" = \{[^}]*"required" = false/);
  });

  test("rejects malformed provider config before spawning", () => {
    expect(() => codexMcpConfigArgs("not json")).toThrow("invalid MCP config for Codex");
    expect(() => codexMcpConfigArgs(JSON.stringify({ mcpServers: { broken: {} } }))).toThrow(
      'MCP server "broken" has neither command nor url',
    );
  });
});

describe("Codex JSONL parser", () => {
  test("parses native events without accepting malformed lines", () => {
    expect(parseCodexJsonLine('{"type":"thread.started","thread_id":"abc"}')).toEqual({
      type: "thread.started",
      thread_id: "abc",
    });
    expect(parseCodexJsonLine("{broken")).toBeNull();
    expect(parseCodexJsonLine("plain text")).toBeNull();
  });
});

/** The agent messages of a turn, read the way the runner reads its stream. */
function agentMessages(stream: string[]): CodexAgentMessage[] {
  const messages: CodexAgentMessage[] = [];
  for (const line of stream) {
    const event = parseCodexJsonLine(line);
    if (event?.type !== "item.completed" || event.item?.type !== "agent_message") continue;
    messages.push({ text: String(event.item.text ?? ""), phase: event.item.phase });
  }
  return messages;
}

describe("Codex turn reply", () => {
  // Streams captured from `codex exec --json` 0.179 on gpt-6.3-astra,
  // 2026-12-18, with the texts shortened.
  const TOOL_TURN = [
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I\u2019ll check the session environment, then run the shell command.","phase":"commentary"}}',
    '{"type":"item.started","item":{"id":"item_1","type":"tool_call","tool":"exec"}}',
    '{"type":"item.completed","item":{"id":"item_3","type":"mcp_tool_call","server":"edmund-harness","tool":"echo_env","arguments":{},"result":null,"error":null,"status":"completed"}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"tool_call","tool":"exec"}}',
    '{"type":"item.completed","item":{"id":"item_5","type":"agent_message","text":"PROBE-OK","phase":"final_answer"}}',
  ];
  const BUILT_IN_MESSAGES = [
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I\u2019ll run both probes in order.","phase":"commentary"}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"ASYNC-PROBE-1","phase":"final_answer"}}',
    '{"type":"item.completed","item":{"id":"item_2","type":"tool_call","tool":"send_message_to_user_async"}}',
    '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"ASYNC-PROBE-2: red or blue?","phase":"final_answer"}}',
    '{"type":"item.completed","item":{"id":"item_4","type":"tool_call","tool":"request_user_input_async"}}',
    '{"type":"item.completed","item":{"id":"item_5","type":"agent_message","text":"done","phase":"final_answer"}}',
  ];

  test("the reply is the final answer, and commentary is counted", () => {
    expect(codexTurnReply(agentMessages(TOOL_TURN))).toEqual({
      reply: "PROBE-OK",
      undelivered: [],
      commentary: 1,
    });
  });

  test("commentary is never the reply, even when nothing follows it", () => {
    // Only the text after the last tool call is sent (OUTPUT_RULES). A turn
    // that ends on its working note has no reply; it does not send the note.
    expect(codexTurnReply(agentMessages(TOOL_TURN.slice(0, -1))).reply).toBe("");
  });

  test("what the CLI's own message tools were given is reported, not lost in silence", () => {
    const outcome = codexTurnReply(agentMessages(BUILT_IN_MESSAGES));
    expect(outcome.reply).toBe("done");
    expect(outcome.undelivered).toEqual(["ASYNC-PROBE-1", "ASYNC-PROBE-2: red or blue?"]);
  });

  test("an older model's messages carry no phase, and the last one is the reply", () => {
    const outcome = codexTurnReply([{ text: "Looking." }, { text: " The answer is 4. " }]);
    expect(outcome).toEqual({ reply: "The answer is 4.", undelivered: [], commentary: 0 });
  });
});

describe("Codex thread context", () => {
  test("fallback estimate divides cumulative input by request count", () => {
    // Only used when the rollout is unreadable. Deliberately errs high for
    // old threads (cumulative numerator) — over-anchoring beats unbounded.
    expect(estimateThreadContext({ input_tokens: 1_312_413 }, 4)).toBe(262_483);
    expect(estimateThreadContext({ input_tokens: 49_428 }, 0)).toBe(49_428);
    expect(estimateThreadContext({}, 3)).toBe(0);
  });

  test("reads the live context from the newest rollout's last token_count", () => {
    const root = join(tmpdir(), `codex-rollout-${process.pid}`);
    const day = join(root, "2026", "08", "11");
    mkdirSync(day, { recursive: true });
    const path = join(day, "rollout-2026-08-11T15-54-34-thread-abc.jsonl");
    const rows = [
      { type: "session_meta", payload: { id: "thread-abc" } },
      {
        type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 50_441 } } },
      },
      { type: "response_item", payload: { type: "message", content: [] } },
      {
        type: "event_msg",
        // The real shape observed 2026-08-11: cumulative 9M, live 199,773.
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 9_025_376 },
            last_token_usage: { input_tokens: 199_773 },
          },
        },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ];
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    try {
      expect(rolloutPathForThread("thread-abc", root)).toBe(path);
      expect(rolloutPathForThread("thread-missing", root)).toBeNull();
      expect(liveContextFromRollout(path)).toBe(199_773);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads how much of the account's allowance is spent from the same row", () => {
    const root = join(tmpdir(), `codex-allowance-${process.pid}`);
    const day = join(root, "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const path = join(day, "rollout-2026-12-18T13-14-16-thread-xyz.jsonl");
    // The row CLI 0.179 wrote on 2026-12-18, with the account fields left out.
    const tokenCount = (usedPercent: number, input: number) => ({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: input }, model_context_window: 258_400 },
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: usedPercent, window_minutes: 10_080, resets_at: 1_798_126_839 },
          secondary: null,
          plan_type: "plus",
        },
      },
    });
    const rows = [
      { type: "session_meta", payload: { id: "thread-xyz" } },
      tokenCount(15, 10_714),
      tokenCount(16, 11_046),
      { type: "event_msg", payload: { type: "task_complete" } },
    ];
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    try {
      expect(allowanceFromRollout(path)).toEqual({
        usedPercent: 16,
        windowMinutes: 10_080,
        resetsAtMs: 1_798_126_839_000,
      });
      expect(allowanceForThread("thread-xyz", root)?.usedPercent).toBe(16);
      // The context reading is still the last request's.
      expect(liveContextFromRollout(path)).toBe(11_046);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a rollout from a CLI that reports no allowance reads as unknown, not as zero", () => {
    const root = join(tmpdir(), `codex-allowance-none-${process.pid}`);
    mkdirSync(root, { recursive: true });
    const path = join(root, "rollout.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5 } } } })}\n`,
    );
    try {
      expect(allowanceFromRollout(path)).toBeNull();
      expect(allowanceFromRollout(join(root, "missing.jsonl"))).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Codex tool identifier rewrite", () => {
  test("normalizes hyphenated server names the way Codex's runtime does", () => {
    // Live day: the prompt taught `mcp__edmund-harness__*` but the runtime
    // exposes `mcp__edmund_harness__*`; the model probed ALL_TOOLS five
    // times per thread rediscovering that.
    expect(codexToolIdentifiers("call `mcp__edmund-harness__send_attachment` then rest")).toContain(
      "mcp__edmund_harness__send_attachment",
    );
    // Unhyphenated identifiers and prose stay untouched.
    const untouched = "auto-attach via mcp__radaromega__get_warnings, self-heal";
    expect(codexToolIdentifiers(untouched)).toBe(untouched);
  });

  test("is applied to the developer instructions in exec args", () => {
    const args = buildCodexExecArgs({
      ...BASE,
      systemPrompt: "Use `mcp__edmund-harness__send_message` for texts.",
    });
    const rendered = args.join("\n");
    expect(rendered).toContain("mcp__edmund_harness__send_message");
    expect(rendered).not.toContain("mcp__edmund-harness__send_message");
  });
});

describe("Codex turn effort", () => {
  const profile = { model: "gpt-6.3-astra", effort: "high" as const };

  test("[codex] effort stands in for [claude] effort on a written turn", () => {
    expect(codexTurnEffort({ codex: { effort: "xhigh" } } as never, profile, null)).toBe("xhigh");
    expect(codexTurnEffort({ codex: {} } as never, profile, null)).toBe("high");
  });

  test("a live call's own effort wins over the backend's", () => {
    // A spoken reply must not think at the written-turn effort first.
    const call = { model: "gpt-6.3-astra", effort: "low" as const, blockedTools: [] };
    expect(codexTurnEffort({ codex: { effort: "xhigh" } } as never, profile, call)).toBe("low");
  });
});

describe("what a Codex turn says ahead of its reply", () => {
  // Measured on the real CLI with the real prompt, 2026-12-18, four runs of
  // each: a quick question wrote no note; asked to say it was on it, the
  // model wrote one, 3 to 4 s in and 7 to 14 s ahead of the answer; a task
  // of several steps wrote one and never more.
  const heard = () => {
    const out: string[] = [];
    return { out, notes: codexNotes((text) => out.push(text)) };
  };

  test("a working note is handed on as it is written, the reply is not", () => {
    const { out, notes } = heard();
    notes.said("On it.", "commentary");
    expect(out).toEqual(["On it."]);
    notes.toolStep();
    notes.said("4 files, 1,411 lines.", "final_answer");
    expect(out).toEqual(["On it."]);
    expect(notes.sent()).toBe(1);
    // The reply the caller sends is the same last answer.
    expect(
      codexTurnReply([
        { text: "On it.", phase: "commentary" },
        { text: "4 files, 1,411 lines.", phase: "final_answer" },
      ]).reply,
    ).toBe("4 files, 1,411 lines.");
  });

  test("an answer that something follows was a message, and is handed on then", () => {
    const { out, notes } = heard();
    notes.said("Starting the build now.", "final_answer");
    expect(out).toEqual([]);
    notes.toolStep();
    expect(out).toEqual(["Starting the build now."]);
    notes.said("Half way.", "final_answer");
    notes.said("Tidying up.", "commentary");
    notes.said("Done.", "final_answer");
    expect(out).toEqual(["Starting the build now.", "Half way.", "Tidying up."]);
  });

  test("an older model's unphased messages are never handed on", () => {
    const { out, notes } = heard();
    notes.said("Looking.");
    notes.toolStep();
    notes.said("Found it.");
    expect(out).toEqual([]);
  });

  test("with nobody to hand them to, nothing is sent and nothing throws", () => {
    const notes = codexNotes(undefined);
    notes.said("On it.", "commentary");
    expect(notes.sent()).toBe(0);
    const failing = codexNotes(() => {
      throw new Error("send failed");
    });
    expect(() => failing.said("On it.", "commentary")).not.toThrow();
  });

  test("the model is told what a note does, the same in every Codex prompt", () => {
    expect(CODEX_NOTES_RULE).toContain("is sent to them as a text the moment you write it");
    expect(CODEX_NOTES_RULE).toContain("For a quick answer write none");
    const runner = readFileSync(join(import.meta.dir, "..", "src/codex/runner.ts"), "utf8");
    expect(runner).toMatch(/\)\}\\n\\n\$\{CODEX_NOTES_RULE\}`;/);
  });

  test("the turn pipeline sends them in order, and the reply after them", () => {
    const turn = readFileSync(join(import.meta.dir, "..", "src/channels/turn.ts"), "utf8");
    // Not on a call: there every message is already spoken as it arrives.
    expect(turn).toContain("onNote: callVoice ? undefined : sendNote,");
    const deliver = turn.slice(turn.indexOf("const sendDeliver = async ("));
    expect(deliver.slice(0, 400)).toContain("await notesOnTheWay;");
    expect(turn).toContain("notesOnTheWay = notesOnTheWay.then(async () => {");
  });
});
