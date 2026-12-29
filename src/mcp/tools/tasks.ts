import { z } from "zod";
import { formatHistoryLines, lastThatFit } from "../../imessage/history-format.ts";
import { taskKey } from "../../sessions/key.ts";
import { historyStamp } from "../../util/clock.ts";
import { findCalled } from "../../util/name-match.ts";
import { mayUseWebsite } from "../../webchat/admission.ts";
import { WebChatStore } from "../../webchat/store.ts";
import { type StoredTask, TaskStore } from "../../webchat/tasks.ts";
import { sideTranscriptOf } from "../../webchat/transcript.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const LISTED = 60;
const READ = 400;
/** A long task is thousands of words; its end says where it stands. */
const SAID_CHARS = 12_000;

const TasksInput = z.object({
  task: z.string().optional().describe("A task's name, or a word from it. Leave out to list them."),
});

const text = (words: string) => ({ content: [{ type: "text" as const, text: words }] });

/**
 * The windows this person opened with Edmund on the website, one for each
 * thing. Read here from the conversation they text in, or from another task.
 */
export function taskTools(ctx: ToolContext): ToolDef[] {
  if (!mayUseWebsite(ctx.config, ctx.sessionKey)) return [];
  let store: WebChatStore | null = null;
  const open = () => {
    store ??= new WebChatStore(ctx.dataDir);
    return { store, tasks: new TaskStore(store.db) };
  };
  return [
    {
      name: "tasks",
      description:
        "The tasks this person opened with you on your website: each a window of its own where you and they talk about one thing. It was you there, but this thread does not show it. Call it when they ask about one, or go on with something you two did there, before asking them to explain it. Without `task`: each one and where it stands. With one: everything said in it, word for word. For what your sub-agents are doing, use list_agents.",
      inputSchema: TasksInput,
      handler: async (raw) => {
        const { task: called } = TasksInput.parse(raw);
        const { store, tasks } = open();
        const all = tasks.list(ctx.sessionKey, READ);
        if (all.length === 0) return text("They have not opened a task on the website yet.");
        if (!called) return text(listOf(all));
        const [found, ...others] = findCalled(all, called, (t) => t.title);
        if (!found) return text(`No task is called "${called}". These are there:\n${listOf(all)}`);
        if (others.length > 0) {
          return text(
            `"${called}" could be any of these; ask for one by its name:\n${listOf([found, ...others])}`,
          );
        }
        const said = sideTranscriptOf(store).inTasks(
          taskKey(ctx.sessionKey, found.id),
          Number.MAX_SAFE_INTEGER,
          READ,
        );
        const { kept, left } = lastThatFit(formatHistoryLines(said, ctx.contacts), SAID_CHARS);
        return text(
          [
            lineOf(found),
            "",
            left > 0 ? `What was said (${left} earlier messages left out):` : "What was said:",
            ...kept,
          ].join("\n"),
        );
      },
    },
  ];
}

const listOf = (tasks: StoredTask[]): string => tasks.slice(0, LISTED).map(lineOf).join("\n");

function lineOf(t: StoredTask): string {
  const line = t.last.body.replace(/\s+/g, " ").trim();
  const said = `${t.last.fromMe ? "you" : "they"} last wrote "${line.slice(0, 160)}${line.length > 160 ? "…" : ""}"`;
  return `- "${t.title}"${t.closedMs === null ? "" : " (closed)"}, ${historyStamp(t.last.atMs)}: ${said}`;
}
