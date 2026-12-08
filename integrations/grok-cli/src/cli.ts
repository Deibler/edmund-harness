/**
 * Driving the Grok CLI (Grok Build, `grok`) headless: the executable, its
 * flags, its environment, the brief it works from, and collecting what it
 * generated. Shared by the agent engine (engine.ts) and the synchronous ask
 * (ask.ts); nothing here knows about agents.db or the MCP surface.
 *
 * Grok saves the images and clips it generates under ~/.grok, outside the
 * folder it was given, so they are copied into the conversation's own
 * images/ or videos/ archive when a run ends.
 *
 * Image and video generation run on the owner's Grok subscription (the CLI's
 * own login), not on the harness's OpenRouter credit.
 */

import { copyFileSync, existsSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve, sep } from "node:path";
import { findBins } from "../../../src/model/mcp-config.ts";
import { generatedPath } from "../../../src/persona/media-paths.ts";

/**
 * Grok reads Claude Code and Cursor skills, hooks, MCP servers, rules and
 * agents from the machine by default. On this Mac those are Edmund's own
 * (~/.claude holds the harness's hooks and settings), and a worker must not
 * inherit them: its skills are the ones in its brief, and it has no hooks.
 */
export const GROK_COMPAT_OFF_ENV: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    ["CLAUDE", "CURSOR"].flatMap((tool) =>
      ["SKILLS", "HOOKS", "MCPS", "RULES", "AGENTS"].map((kind) => [
        `GROK_${tool}_${kind}_ENABLED`,
        "false",
      ]),
    ),
  ),
);

/** What the CLI needs from the harness's environment, and nothing else: no
 *  harness credentials or settings reach a third-party CLI. */
const PASSED_THROUGH = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"];

/**
 * The environment for a Grok run: the basics of `from`, any GROK_* settings
 * the operator exported, and the switches that keep Claude/Cursor config out.
 */
export function grokEnv(
  from: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(from)) {
    if (value === undefined) continue;
    if (PASSED_THROUGH.includes(key) || key.startsWith("GROK_")) env[key] = value;
  }
  return { ...env, ...GROK_COMPAT_OFF_ENV, ...extra };
}

/** The `grok` executable: the configured path, else the first one installed. */
export function grokExecutable(configured?: string): string {
  if (configured) {
    if (!existsSync(configured)) {
      throw new Error(`Grok CLI not found at ${configured} ([grok_cli].bin)`);
    }
    return configured;
  }
  const found = findBins("grok")[0];
  if (!found) {
    throw new Error("Grok CLI not found; install Grok Build (`grok`) and log in on this machine");
  }
  return found;
}

/** Whether a Grok CLI can be found, without throwing. */
export function grokCliProblem(bin?: string): string | null {
  try {
    grokExecutable(bin);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export type GrokArgsInput = {
  rules: string;
  maxTurns: number;
  model?: string;
  /** A Grok conversation to carry on rather than begin. */
  resumeSession?: string;
  /** [security].model_host_access is not "full": run under Grok's own
   *  `workspace` sandbox instead of none. */
  sandboxed: boolean;
  /** Grok's own tool ids to take away (its shell is `run_terminal_cmd`,
   *  sub-agents `task`, file writes `write` and edits `search_replace`). */
  disallowed: readonly string[];
};

/** The tool ids no Grok run here may use: its own sub-agents would run
 *  outside the harness's agent lifecycle, the reaper and the cancel. */
const ALWAYS_DISALLOWED = ["task"];

/** What a worker without host access loses besides: the shell. */
export const NO_SHELL = ["run_terminal_cmd"];

/** What an ask loses: it advises, it does not change anything. */
export const READ_ONLY = ["run_terminal_cmd", "write", "search_replace"];

/**
 * Flags for one headless run. The prompt goes on stdin (`-p` with no words).
 *
 * `--always-approve` is required: headless, every tool call is otherwise
 * refused for want of someone to approve it. The sandbox follows the
 * harness's host access, as Codex's does (src/codex/runner.ts): with full
 * access Grok runs with none, the same trust a Claude worker has; otherwise
 * under `workspace`, which confines writes to the working directory and temp.
 * Grok saves generated images and clips under ~/.grok, which every profile
 * but `devbox` (all of the disk) keeps its tools from writing, so image and
 * video generation only work with full access.
 */
export function buildGrokArgs(input: GrokArgsInput): string[] {
  const disallowed = [...new Set([...ALWAYS_DISALLOWED, ...input.disallowed])];
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--always-approve",
    "--sandbox",
    input.sandboxed ? "workspace" : "off",
    "--no-memory",
    "--no-auto-update",
    "--max-turns",
    String(input.maxTurns),
    ...(input.model ? ["-m", input.model] : []),
    ...(input.resumeSession ? ["--resume", input.resumeSession] : []),
    "--disallowed-tools",
    disallowed.join(","),
    "--no-subagents",
    // One argument, so a brief that happens to begin with "-" is not a flag.
    `--rules=${input.rules}`,
  ];
}

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".m4v"]);

/** Which archive a generated file belongs in, or null for anything else. */
export function mediaKind(path: string): "images" | "videos" | null {
  const ext = extname(path).toLowerCase();
  if (IMAGE_EXT.has(ext)) return "images";
  if (VIDEO_EXT.has(ext)) return "videos";
  return null;
}

type ToolCallEvent = {
  type?: string;
  subtype?: string;
  tool_call?: Record<string, { result?: { success?: { path?: unknown } } } | undefined>;
};

/**
 * The media file a completed Grok tool call produced, if any. Image and video
 * tools report `result.success.path` (an absolute path); keyed by tool rather
 * than by name, so a renamed or new generation tool is still collected.
 */
export function generatedMediaPath(event: unknown): string | null {
  const evt = event as ToolCallEvent;
  if (evt?.type !== "tool_call" || evt.subtype !== "completed" || !evt.tool_call) return null;
  for (const call of Object.values(evt.tool_call)) {
    const path = call?.result?.success?.path;
    if (typeof path === "string" && isAbsolute(path) && mediaKind(path)) return path;
  }
  return null;
}

/**
 * Copy what Grok generated into the conversation's archive and return where
 * each landed. A file Grok already saved inside the workspace stays where it
 * is. A path that no longer exists is skipped, not fatal: the run's text
 * result still stands.
 */
export function archiveGrokMedia(paths: readonly string[], workspace: string): string[] {
  const root = resolve(workspace) + sep;
  const out: string[] = [];
  for (const src of new Set(paths)) {
    const kind = mediaKind(src);
    if (!kind) continue;
    try {
      if (!statSync(src).isFile()) continue;
    } catch {
      continue;
    }
    if (resolve(src).startsWith(root)) {
      out.push(src);
      continue;
    }
    const name = basename(src, extname(src));
    const dest = generatedPath(workspace, kind, extname(src).toLowerCase(), `grok-${name}`);
    copyFileSync(src, dest);
    out.push(dest);
  }
  return out;
}

/** A skill tied to a task: its name, its folder, and the SKILL.md text. */
type BriefSkill = { name: string; dir: string; body: string };

export type GrokBriefInput = {
  workspace: string;
  skills: readonly BriefSkill[];
  referenceImages: readonly string[];
};

/**
 * The rules appended to Grok's system prompt. Grok's own task is the prompt;
 * this says who it works for, where it may write, and how to report, then
 * carries the skill playbooks Edmund chose for the job.
 */
export function grokBrief(input: GrokBriefInput): string {
  const lines = [
    "You are a worker for Edmund, an iMessage assistant. Edmund gave you this task and will relay your result; you are not talking to the person Edmund is helping, and you cannot message anyone.",
    "",
    `Your working directory is the conversation's folder: ${input.workspace}`,
    "- Save anything you make there, in a subfolder named for the task (create it). Edmund delivers files from there.",
    "- Never write, rename or delete anything in images/, videos/, voice-memos/ or any received-*/ folder: they are the conversation's archive. You may read from them.",
    "- Images and videos you generate are copied into images/ and videos/ automatically when you finish; you do not need to move them.",
    "- Do not start long-running servers or background processes; this run ends when you give your final answer.",
    "",
    "Your final message is your report to Edmund. Keep it short: what you made or found, and the absolute path of every file you wrote. If something failed or was refused, say exactly what and why. Never claim an image or file exists unless a tool returned its path.",
  ];
  if (input.referenceImages.length > 0) {
    lines.push(
      "",
      "Reference images for this task (pass them to the image or video tool as reference_image_paths, or open them, as the task needs):",
      ...input.referenceImages.map((p) => `- ${p}`),
    );
  }
  for (const skill of input.skills) {
    lines.push(
      "",
      `=== Skill: ${skill.name} (its files are in ${skill.dir}) ===`,
      "Follow this playbook where it applies to your task. Where it says to call one of Edmund's tools (send_message, send_attachment, generate_image and the like), you do not have them: do the equivalent with your own tools and leave delivery to Edmund.",
      "",
      skill.body.trim(),
    );
  }
  return lines.join("\n");
}
