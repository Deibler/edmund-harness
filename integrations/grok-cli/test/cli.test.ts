/**
 * Driving the Grok CLI headless (src/cli.ts, src/ask.ts): its flags, the
 * environment it gets, the brief, collecting what it generated, and one ask
 * against a stand-in executable that speaks Grok's stream-json.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsk } from "../src/ask.ts";
import {
  GROK_WORKER_ENV,
  NO_SHELL,
  NO_WRITE_TOOLS,
  archiveGrokMedia,
  briefAccess,
  buildGrokArgs,
  generatedMediaPath,
  grokBrief,
  grokCliProblem,
  grokEnv,
  mediaKind,
} from "../src/cli.ts";

const root = mkdtempSync(join(tmpdir(), "grok-cli-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

const flagValues = (args: string[], name: string) =>
  args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));

describe("the flags", () => {
  test("a headless, approved, folder-sandboxed run without sub-agents, code runner, media or connectors", () => {
    const args = buildGrokArgs({ rules: "be brief", maxTurns: 12, access: "workspace" });
    expect(args[0]).toBe("-p");
    expect(flag(args, "--output-format")).toBe("stream-json");
    expect(args).toContain("--always-approve");
    expect(flag(args, "--sandbox")).toBe("workspace");
    expect(args).not.toContain("--tools");
    expect(flagValues(args, "--deny")).toEqual(["mcp__*"]);
    expect(args).toContain("--no-memory");
    expect(args).toContain("--no-subagents");
    expect(flag(args, "--max-turns")).toBe("12");
    expect(flag(args, "--disallowed-tools")).toBe("task,Execute,image_gen,GenerateVideo");
    expect(args).not.toContain("-m");
    expect(args).not.toContain("--resume");
    expect(args.at(-1)).toBe("--rules=be brief");
  });

  test("a no-write run: unsandboxed, read, web and media tools only, failing closed", () => {
    const args = buildGrokArgs({ rules: "make it", maxTurns: 5, access: "no-write" });
    expect(flag(args, "--sandbox")).toBe("off");
    expect(flag(args, "--tools")).toBe(NO_WRITE_TOOLS.join(","));
    expect(NO_WRITE_TOOLS).toContain("image_gen");
    expect(NO_WRITE_TOOLS).not.toContain("write");
    expect(flagValues(args, "--deny")).toEqual(["Bash", "mcp__*"]);
    expect(flag(args, "--disallowed-tools")).toBe(
      "task,Execute,run_terminal_cmd,search_replace,write",
    );
  });

  test("model, resume and taken-away tools, without duplicates", () => {
    const args = buildGrokArgs({
      rules: "-starts with a dash",
      maxTurns: 3,
      model: "grok-4.7",
      resumeSession: "sess-1",
      access: "workspace",
      disallowed: [...NO_SHELL, "task"],
    });
    expect(flag(args, "-m")).toBe("grok-4.7");
    expect(flag(args, "--resume")).toBe("sess-1");
    expect(flag(args, "--disallowed-tools")).toBe(
      "task,Execute,image_gen,GenerateVideo,run_terminal_cmd",
    );
    expect(args.at(-1)).toBe("--rules=-starts with a dash");
    expect(NO_SHELL).toEqual(["run_terminal_cmd"]);
  });
});

describe("the environment", () => {
  test("passes the basics and GROK_ settings, never harness secrets", () => {
    const env = grokEnv(
      {
        PATH: "/bin",
        HOME: "/Users/x",
        GROK_MODEL: "grok-4.7",
        OPENROUTER_API_KEY: "secret",
        ANTHROPIC_API_KEY: "secret",
        EDMUND_SESSION_KEY: "imessage:dm:+1",
        UNSET: undefined,
      },
      { EDMUND_SANDBOX_PATH: "/tmp/s" },
    );
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/Users/x");
    expect(env.GROK_MODEL).toBe("grok-4.7");
    expect(env.EDMUND_SANDBOX_PATH).toBe("/tmp/s");
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.EDMUND_SESSION_KEY).toBeUndefined();
    expect("UNSET" in env).toBe(false);
  });

  test("switches off Claude and Cursor config and workflows, even if exported otherwise", () => {
    const env = grokEnv({ GROK_CLAUDE_HOOKS_ENABLED: "true", GROK_WORKFLOWS: "1" });
    expect(env.GROK_CLAUDE_HOOKS_ENABLED).toBe("false");
    expect(env.GROK_WORKFLOWS).toBe("0");
    const compat = Object.keys(GROK_WORKER_ENV).filter((k) => k !== "GROK_WORKFLOWS");
    expect(compat).toHaveLength(10);
    for (const key of compat) expect(env[key]).toBe("false");
  });

  test("a configured executable that is missing is a problem, said plainly", () => {
    expect(grokCliProblem(join(root, "no-grok"))).toContain("not found");
    expect(grokCliProblem(process.execPath)).toBeNull();
  });
});

describe("generated media", () => {
  test("kind by extension", () => {
    expect(mediaKind("/a/b.PNG")).toBe("images");
    expect(mediaKind("/a/b.mp4")).toBe("videos");
    expect(mediaKind("/a/b.txt")).toBeNull();
  });

  test("a completed tool call's absolute media path, whatever the tool", () => {
    const call = (path: unknown, subtype = "completed") => ({
      type: "tool_call",
      subtype,
      tool_call: { someNewImageTool: { result: { success: { path } } } },
    });
    expect(generatedMediaPath(call("/g/assets/cat.jpg"))).toBe("/g/assets/cat.jpg");
    expect(generatedMediaPath(call("/g/assets/cat.jpg", "started"))).toBeNull();
    expect(generatedMediaPath(call("relative/cat.jpg"))).toBeNull();
    expect(generatedMediaPath(call("/g/notes.md"))).toBeNull();
    expect(generatedMediaPath({ type: "assistant" })).toBeNull();
    expect(generatedMediaPath(null)).toBeNull();
  });

  test("copied into the conversation's archive; files already in it stay put", () => {
    const workspace = join(root, "ws");
    const outside = join(root, "grok-assets");
    mkdirSync(join(workspace, "posters"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const made = join(outside, "sunset.jpg");
    const inside = join(workspace, "posters", "draft.png");
    writeFileSync(made, "jpg");
    writeFileSync(inside, "png");

    const out = archiveGrokMedia([made, made, inside, join(outside, "gone.png")], workspace);
    expect(out).toHaveLength(2);
    expect(out[0]).toStartWith(join(workspace, "images"));
    expect(out[0]).toContain("grok-sunset");
    expect(out[0]).toEndWith(".jpg");
    expect(existsSync(out[0] as string)).toBe(true);
    expect(out[1]).toBe(inside);
  });
});

describe("the brief", () => {
  test("names the workspace, the archive rule, the report, refs and skills", () => {
    const brief = grokBrief({
      workspace: "/s/dm_1",
      referenceImages: ["/s/dm_1/received-images/a.jpg"],
      skills: [{ name: "generation", dir: "/skills/generation", body: "  Use 9:16.  " }],
    });
    expect(brief).toContain("/s/dm_1");
    expect(brief).toContain("received-*/");
    expect(brief).toContain("final message is your report");
    expect(brief).toContain("- /s/dm_1/received-images/a.jpg");
    expect(brief).toContain("=== Skill: generation (its files are in /skills/generation) ===");
    expect(brief).toContain("Use 9:16.");
  });

  test("leaves out the sections it has nothing for", () => {
    const brief = grokBrief({ workspace: "/s", referenceImages: [], skills: [] });
    expect(brief).not.toContain("Reference images");
    expect(brief).not.toContain("=== Skill");
  });

  test("a media skill makes a no-write run; anything else is sandboxed to the folder", () => {
    const skill = (name: string) => ({ name, dir: `/skills/${name}`, body: "" });
    const media = grokBrief({
      workspace: "/s",
      referenceImages: [],
      skills: [skill("generation")],
    });
    const work = grokBrief({ workspace: "/s", referenceImages: [], skills: [skill("teams")] });
    expect(briefAccess(media)).toBe("no-write");
    expect(media).toStartWith("# Your role");
    expect(media).toContain("no shell");
    expect(briefAccess(work)).toBe("workspace");
    expect(work).toContain("cannot write outside the folder");
    expect(work).toContain("cannot generate images or video");
    expect(briefAccess(grokBrief({ workspace: "/s", referenceImages: [], skills: [] }))).toBe(
      "workspace",
    );
  });
});

/** A stand-in `grok`: a shell script that answers as the CLI does. */
function fakeGrok(name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const askBase = {
  prompt: "is this a good plan?",
  rules: "advise",
  maxTurns: 3,
  env: grokEnv(process.env),
};

describe("an ask", () => {
  test("returns the answer, the thread and what it generated", async () => {
    const workspace = join(root, "ask-ws");
    mkdirSync(workspace, { recursive: true });
    const img = join(root, "ask-img.png");
    writeFileSync(img, "png");
    const exe = fakeGrok(
      "grok-ok",
      [
        "cat > /dev/null",
        `echo '{"type":"system","subtype":"init","session_id":"th-1","model":"grok"}'`,
        `echo '{"type":"tool_call","subtype":"completed","tool_call":{"img":{"result":{"success":{"path":"${img}"}}}}}'`,
        `echo '{"type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}'`,
        `echo '{"type":"result","result":"Yes, with one change.","session_id":"th-1"}'`,
      ].join("\n"),
    );
    const out = await runAsk({ ...askBase, executable: exe, workspace, timeoutMs: 10_000 });
    expect(out.error).toBeNull();
    expect(out.timedOut).toBe(false);
    expect(out.text).toBe("Yes, with one change.");
    expect(out.session).toBe("th-1");
    expect(out.files).toHaveLength(1);
    expect(out.files[0]).toStartWith(join(workspace, "images"));
  });

  test("a CLI that fails with nothing said is an error with its exit code", async () => {
    const exe = fakeGrok("grok-fail", "cat > /dev/null\necho 'not logged in' >&2\nexit 3");
    const out = await runAsk({ ...askBase, executable: exe, workspace: root, timeoutMs: 10_000 });
    expect(out.error).toContain("3");
    expect(out.error).toContain("not logged in");
  });

  test("is stopped at its time limit and keeps what it said", async () => {
    const exe = fakeGrok(
      "grok-slow",
      [
        "cat > /dev/null",
        `echo '{"type":"system","subtype":"init","session_id":"th-2"}'`,
        `echo '{"type":"assistant","message":{"content":[{"type":"text","text":"thinking it over"}]}}'`,
        // The sleep must not hold stdout, or the run would not close when sh exits.
        "sleep 20 >/dev/null 2>&1 &",
        "trap 'kill $! 2>/dev/null; exit 130' INT",
        "wait",
      ].join("\n"),
    );
    const started = Date.now();
    const out = await runAsk({ ...askBase, executable: exe, workspace: root, timeoutMs: 500 });
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(out.timedOut).toBe(true);
    expect(out.error).toBeNull();
    expect(out.session).toBe("th-2");
    expect(out.text).toContain("thinking it over");
  });
});
