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
 * Grok's workflows are off too: they run code (`Execute`, with its own file
 * writes) and start agents outside the harness's lifecycle.
 */
export const GROK_WORKER_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(
    ["CLAUDE", "CURSOR"].flatMap((tool) =>
      ["SKILLS", "HOOKS", "MCPS", "RULES", "AGENTS"].map((kind) => [
        `GROK_${tool}_${kind}_ENABLED`,
        "false",
      ]),
    ),
  ),
  GROK_WORKFLOWS: "0",
});

/** What the CLI needs from the harness's environment, and nothing else: no
 *  harness credentials or settings reach a third-party CLI. */
const PASSED_THROUGH = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"];

/**
 * The environment for a Grok run: the basics of `from`, any GROK_* settings
 * the operator exported, and the switches that keep Claude/Cursor config and
 * Grok's workflows out.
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
  return { ...env, ...GROK_WORKER_ENV, ...extra };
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

/**
 * The two ways a run may touch the disk.
 *
 * - `workspace`: every tool but image and video generation (they could not
 *   save), under Grok's `workspace` sandbox, which macOS enforces: it writes
 *   only the conversation's folder and the temp folders. For research,
 *   drafting, a build.
 * - `no-write`: only the tools that read, search the web and generate images
 *   and video. Grok saves what it generates in ~/.grok, which its own sandbox
 *   rule keeps every tool from writing (there is no setting to move it), so a
 *   run that generates media runs unsandboxed with nothing that could write,
 *   edit or delete a file. Asks run this way too.
 */
export type GrokAccess = "workspace" | "no-write";

export type GrokArgsInput = {
  rules: string;
  maxTurns: number;
  model?: string;
  /** A Grok conversation to carry on rather than begin. */
  resumeSession?: string;
  access: GrokAccess;
  /** More of Grok's own tool ids to take away (its shell is
   *  `run_terminal_cmd`). */
  disallowed?: readonly string[];
};

/**
 * Taken from every run: its own sub-agents (`task`) and code runner
 * (`Execute`) would work outside the harness's agent lifecycle, the reaper
 * and the cancel, and `Execute` writes files no tool rule sees.
 */
const ALWAYS_DISALLOWED = ["task", "Execute"];

/**
 * Every MCP tool, refused at call time. A worker sees the connectors on the
 * owner's Grok account (a Google Drive, the sky cameras, ...), which reach
 * far outside the conversation; it works with its own tools only.
 */
const NO_MCP = "mcp__*";

/** What a `workspace` worker without host access loses besides: the shell. */
export const NO_SHELL = ["run_terminal_cmd"];

/**
 * A `no-write` run's whole toolset, by the ids `--tools` takes. An id Grok no
 * longer knows makes it ignore the list (it warns and keeps every tool), so
 * the run also takes away the shell, edits, writes and deletes by name and
 * denies the shell by rule: a stale list fails closed.
 */
export const NO_WRITE_TOOLS = [
  "read_file",
  "grep",
  "web_search",
  "web_fetch",
  "image_gen",
  "GenerateVideo",
];
const NO_WRITE_DISALLOWED = ["run_terminal_cmd", "search_replace", "write"];

/** Taken from a `workspace` run: under its sandbox they cannot save. */
const MEDIA_TOOLS = ["image_gen", "GenerateVideo"];

/**
 * Flags for one headless run. The prompt goes on stdin (`-p` with no words).
 *
 * `--always-approve` is required: headless, every tool call is otherwise
 * refused for want of someone to approve it. Deny rules still hold under it.
 */
export function buildGrokArgs(input: GrokArgsInput): string[] {
  const noWrite = input.access === "no-write";
  const disallowed = [
    ...new Set([
      ...ALWAYS_DISALLOWED,
      ...(noWrite ? NO_WRITE_DISALLOWED : MEDIA_TOOLS),
      ...(input.disallowed ?? []),
    ]),
  ];
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--always-approve",
    "--sandbox",
    noWrite ? "off" : "workspace",
    ...(noWrite ? ["--tools", NO_WRITE_TOOLS.join(","), "--deny", "Bash"] : []),
    "--deny",
    NO_MCP,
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

/** Skills whose task is to generate images or video: a run tied to one is
 *  a `no-write` run (see GrokAccess). */
const MEDIA_SKILLS = new Set(["generation", "image-gen"]);

/** The line that marks a brief as a `no-write` run. The brief is what a run
 *  and every later resume of it is prepared from, so the mark goes there. */
const NO_WRITE_MARK = "This run makes images or video.";

/** How a run prepared from this brief may touch the disk. */
export function briefAccess(brief: string): GrokAccess {
  return brief.includes(NO_WRITE_MARK) ? "no-write" : "workspace";
}

/**
 * Who a worker is and how it works, appended to Grok's own system prompt
 * (`--rules`): Grok's prompt keeps the know-how for its tools, this adds the
 * job. The task itself is the prompt; the skill playbooks Edmund tied to it
 * follow.
 */
export function grokBrief(input: GrokBriefInput): string {
  const media = input.skills.some((s) => MEDIA_SKILLS.has(s.name));
  const lines = [
    "# Your role",
    "",
    "You are one of Edmund's workers. Edmund is an assistant that lives in iMessage and helps a family and their friends; it gave you this task and will deliver your result. You never talk to the person Edmund is helping, and you cannot message anyone. Edmund may send you more context or a correction while you work, and may come back later with a next round in this same conversation.",
    "",
    "How to work:",
    "- Do the task as it is written, once and well. When the result meets the task, stop. Do not keep polishing, add extras nobody asked for, or try a second approach to something that already worked: Edmund can ask for another round.",
    "- If the task is unclear or cannot be done, say so in your report rather than guessing at something else.",
    "- Look at what you make before you report it. Never claim a file exists unless a tool returned its path.",
    "",
    `Your working directory is the conversation's folder: ${input.workspace}`,
    "- Never write, rename or delete anything in images/, videos/, voice-memos/ or any received-*/ folder: they are the conversation's archive. You may read from them.",
  ];
  if (media) {
    lines.push(
      "- Images and videos you generate are copied into images/ and videos/ automatically when you finish; do not move them.",
      "",
      NO_WRITE_MARK,
      "You have the image and video tools, file reading and web search; nothing that writes, edits or deletes files, and no shell. Generate with the image or video tool directly. An edit of a photo is one call to the image tool with the photo as its reference, not a compositing job.",
    );
  } else {
    lines.push(
      "- Save anything you make there, in a subfolder named for the task (create it). You cannot write outside the folder.",
      "- Do not start long-running servers or background processes; this run ends when you give your final answer.",
      "- This run cannot generate images or video. If the task needs them, say so in your report and Edmund will run that part separately.",
    );
  }
  lines.push(
    "",
    "Your final message is your report to Edmund. Keep it short: what you made or found, and the absolute path of every file you wrote or generated. If something failed or was refused, say exactly what and why.",
  );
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
