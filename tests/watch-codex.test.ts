/**
 * The security watch sees a Codex worker's tool calls as it sees a Claude
 * worker's.
 *
 * Until 2026-12-18 a Codex worker was started with no hooks, so nothing it
 * did reached the watch: no alert, no refusal, and no settled note beside a
 * tool's result. Measured that day on CLI 0.179: Codex's hooks fire for the
 * shell, file patches, web reads and tool-server calls, carry the same
 * fields as Claude Code's, stop a call on the same answer, and let the call
 * run when nothing answers. The bodies below are the ones it sent.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodexExecArgs } from "../src/codex/runner.ts";
import { codexWatchHookArgs } from "../src/security/watch/address.ts";
import { callsFromCodex } from "../src/watch/codex-call.ts";
import { hookAnswerer } from "../src/watch/server.ts";
import type { ToolCall } from "../src/watch/service.ts";

const CWD = "/work/sandbox";
const PATCH =
  "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** Add File: notes/b.txt\n+one\n+two\n*** End Patch";

describe("a Codex tool call, in the watch's words", () => {
  test("the shell is Bash with a command, as on Claude", () => {
    expect(
      callsFromCodex({ tool_name: "Bash", tool_input: { command: "echo hi" }, tool_use_id: "c1" }),
    ).toEqual([{ tool: "Bash", input: { command: "echo hi" }, id: "c1" }]);
  });

  test("a patch is one write for each file it touches, by absolute path", () => {
    const calls = callsFromCodex({
      tool_name: "apply_patch",
      tool_input: { command: PATCH },
      cwd: CWD,
    });
    expect(calls.map((c) => [c.tool, c.input.file_path, c.input.content])).toEqual([
      ["Write", "/work/sandbox/a.txt", "hi"],
      ["Write", "/work/sandbox/notes/b.txt", "one\ntwo"],
    ]);
  });

  test("an edit, a delete and a move name the files they change", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: /etc/hosts",
      "@@",
      "-old",
      "+new line",
      "*** Delete File: gone.txt",
      "*** Update File: from.txt",
      "*** Move to: to.txt",
      "+moved text",
      "*** End Patch",
    ].join("\n");
    const calls = callsFromCodex({
      tool_name: "apply_patch",
      tool_input: { command: patch },
      cwd: CWD,
    });
    expect(calls.map((c) => [c.tool, c.input.file_path])).toEqual([
      ["Edit", "/etc/hosts"],
      ["Edit", "/work/sandbox/gone.txt"],
      // A move changes the file it leaves and writes the one it makes.
      ["Edit", "/work/sandbox/from.txt"],
      ["Write", "/work/sandbox/to.txt"],
    ]);
    expect(calls[0]!.input.new_string).toBe("new line");
  });

  test("a web search and a page read are WebSearch and WebFetch", () => {
    expect(
      callsFromCodex({
        tool_name: "webrun",
        tool_input: {
          search_query: [{ q: "IANA example domain" }],
          open: [{ ref_id: "https://site.example/page?x=1" }, { ref_id: "turn0search0" }],
        },
      }).map((c) => [c.tool, c.input]),
    ).toEqual([
      ["WebSearch", { query: "IANA example domain" }],
      ["WebFetch", { url: "https://site.example/page?x=1" }],
    ]);
  });

  test("a tool server's name gets its hyphen back", () => {
    const name = (tool: string) => callsFromCodex({ tool_name: tool, tool_input: {} })[0]!.tool;
    expect(name("mcp__edmund_harness__send_message")).toBe("mcp__edmund-harness__send_message");
    expect(name("mcp__chrome_devtools__navigate_page")).toBe("mcp__chrome-devtools__navigate_page");
    expect(name("mcp__acct_hevy__list_workouts")).toBe("mcp__acct-hevy__list_workouts");
    // One with no hyphen, and a tool nothing here knows, are left as they are.
    expect(name("mcp__openskycam__footage")).toBe("mcp__openskycam__footage");
    expect(name("view_image")).toBe("view_image");
  });
});

describe("the watch's endpoint, called by a Codex worker", () => {
  const KEY = "k-test";
  const post = (path: string, body: unknown) =>
    new Request(`http://127.0.0.1:1${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  function endpoint(refuse?: (call: ToolCall) => boolean) {
    const before: ToolCall[] = [];
    const after: ToolCall[] = [];
    const hooks = hookAnswerer(
      {
        before: async (_session, call) => {
          before.push(call);
          return refuse?.(call) ? { allow: false, reason: "not that file" } : { allow: true };
        },
        after: async (_session, call) => {
          after.push(call);
        },
      },
      async () => ({}),
      () => KEY,
    );
    return { hooks, before, after };
  }
  const body = {
    tool_name: "apply_patch",
    tool_input: { command: PATCH },
    tool_use_id: "c9",
    cwd: CWD,
  };

  test("the call is weighed in the watch's words, each file on its own", async () => {
    const e = endpoint();
    const res = await e.hooks.answer(post("/pre/imessage%3Adm%3A%2B15550100009?cli=codex", body));
    expect(await res.json()).toEqual({});
    expect(e.before.map((c) => c.tool)).toEqual(["Write", "Write"]);
    await e.hooks.answer(
      post("/post/imessage%3Adm%3A%2B15550100009?cli=codex", { ...body, tool_response: "ok" }),
    );
    expect(e.after.map((c) => c.input.file_path)).toEqual([
      "/work/sandbox/a.txt",
      "/work/sandbox/notes/b.txt",
    ]);
  });

  test("one refused file refuses the whole patch, in the answer Codex stops on", async () => {
    const e = endpoint((call) => String(call.input.file_path).endsWith("b.txt"));
    const res = await e.hooks.answer(post("/pre/imessage%3Adm%3A%2B15550100009?cli=codex", body));
    expect(await res.json()).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "not that file",
      },
    });
  });

  test("a Claude worker's call is passed on as it came", async () => {
    const e = endpoint();
    await e.hooks.answer(
      post("/pre/imessage%3Adm%3A%2B15550100009", {
        tool_name: "mcp__edmund_harness__x",
        tool_input: {},
      }),
    );
    expect(e.before.map((c) => c.tool)).toEqual(["mcp__edmund_harness__x"]);
  });
});

describe("a Codex worker is started with the watch's hooks", () => {
  const args = codexWatchHookArgs({ port: 4123, key: "k-test" }, "imessage:dm:+15550100009");

  test("both hooks relay to the watch, and the CLI is told to run them", () => {
    // Without the flag the CLI accepts the hooks and runs none of them.
    expect(args[0]).toBe("--dangerously-bypass-hook-trust");
    const [pre, post] = [args[2]!, args[4]!];
    expect(pre).toStartWith("hooks.PreToolUse=");
    expect(post).toStartWith("hooks.PostToolUse=");
    expect(pre).toContain("http://127.0.0.1:4123/pre/imessage%3Adm%3A%2B15550100009?cli=codex");
    expect(post).toContain("http://127.0.0.1:4123/post/imessage%3Adm%3A%2B15550100009?cli=codex");
    expect(pre).toContain("Authorization: Bearer k-test");
    // The entry parses as the TOML the CLI reads.
    const parsed = Bun.TOML.parse(pre.replace(/^hooks\.PreToolUse=/, "v = ")) as {
      v: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
    };
    expect(parsed.v[0]!.matcher).toBe("*");
    expect(parsed.v[0]!.hooks[0]!.type).toBe("command");
  });

  test("no watch, no hooks", () => {
    expect(codexWatchHookArgs(null, "imessage:dm:+15550100009")).toEqual([]);
  });

  test("they are on a new thread and on a resumed one, ahead of the prompt", () => {
    for (const resumeSessionId of [null, "019b0000-0000-7000-8000-0000000c0de1"]) {
      const built = buildCodexExecArgs({
        model: "gpt-test-9",
        effort: "low",
        systemPrompt: "x",
        mcpConfig: '{"mcpServers":{}}',
        guest: false,
        resumeSessionId,
        watchHooks: args,
      });
      expect(built).toContain("--dangerously-bypass-hook-trust");
      expect(built.indexOf(args[2]!)).toBeGreaterThan(0);
      expect(built.indexOf(args[2]!)).toBeLessThan(built.length - 2);
      expect(built.at(-1)).toBe("-");
    }
  });

  test("a live call's turn refuses the shell and has no web tool, with or without a watch", () => {
    // Measured on CLI 0.179: a hook that names Bash refused the shell and
    // nothing else, the watch's hook beside it still saw every call, and
    // with web_search disabled the model said it had no web tool.
    const reason = "The shell isn't available during a live call.";
    const both = codexWatchHookArgs({ port: 4123, key: "k-test" }, "imessage:dm:+15550100009", {
      refuseShell: reason,
    });
    // One value for the event: a second would replace the first.
    expect(both.filter((arg) => arg.startsWith("hooks.PreToolUse="))).toHaveLength(1);
    const parsed = Bun.TOML.parse(both[2]!.replace(/^hooks\.PreToolUse=/, "v = ")) as {
      v: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
    };
    expect(parsed.v.map((entry) => entry.matcher)).toEqual(["Bash", "*"]);
    // What the hook prints is the answer Codex stops a call on.
    const printed = parsed.v[0]!.hooks[0]!.command.replace(/^\/bin\/echo '/, "").replace(/'$/, "");
    expect(JSON.parse(printed).hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "The shell isnt available during a live call.",
    });
    const alone = codexWatchHookArgs(null, "imessage:dm:+15550100009", { refuseShell: reason });
    expect(alone[0]).toBe("--dangerously-bypass-hook-trust");
    expect(alone[2]).toStartWith('hooks.PreToolUse=[{matcher="Bash"');
    expect(alone).toHaveLength(3);

    const built = buildCodexExecArgs({
      model: "gpt-test-9",
      effort: "low",
      systemPrompt: "x",
      mcpConfig: '{"mcpServers":{}}',
      guest: false,
      noWebSearch: true,
    });
    expect(built.join(" ")).toContain('-c web_search="disabled"');
    const runner = readFileSync(join(import.meta.dir, "..", "src/codex/runner.ts"), "utf8");
    expect(runner).toContain(
      'refuseShell: call?.blockedTools.includes("Bash") ? CALL_SHELL_REFUSAL : undefined,',
    );
    expect(runner).toContain('noWebSearch: call?.blockedTools.includes("WebSearch") === true,');
  });

  test("the turn runner and the sub-agent runner both pass them", () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");
    const turns = read("src/codex/runner.ts");
    expect(turns).toContain("const watchAddress = readWatchAddress(config.paths.data_dir);");
    expect(turns).toContain("watchHooks: codexWatchHookArgs(watchAddress, input.sessionKey, {");
    expect(read("scripts/agent-runner.ts")).toMatch(
      /watchHooks: codexWatchHookArgs\(readWatchAddress\(dataDir\), `agent:\$\{id\}`\)/,
    );
  });
});
