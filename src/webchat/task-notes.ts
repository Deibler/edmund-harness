import { envelopeStamp } from "../util/clock.ts";
import type { WebMessage } from "./store.ts";
import type { StoredTask } from "./tasks.ts";

/**
 * What Edmund is told of the tasks someone starts on the website
 * (`tasks.ts`). In a task he is the same Edmund in a window beside the
 * conversation, and each of the two has to know of the other: the task what
 * it is, and the conversation what came of it.
 */

const NEWS_BYTES = 1_500;
const QUOTED = 260;
/** Open tasks named when a conversation begins with nothing before it. */
const LISTED = 10;

const clip = (text: string, n = QUOTED): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > n ? `${line.slice(0, n)}…` : line;
};
const quoted = (m: Pick<WebMessage, "body" | "files">): string =>
  m.body.trim() ? `"${clip(m.body)}"` : `${m.files.length} file${m.files.length === 1 ? "" : "s"}`;

const NEWS =
  "In tasks with this person since your last turn here (each a window of its own on your website, where you and they talk about one thing). It was you there; only the record here does not show it:";

/** What happened in tasks, for the conversation's next turn. */
export function taskNews(
  tasks: ReadonlyArray<StoredTask & { toldId: number }>,
  since: (id: string, afterId: number) => WebMessage[],
): string | null {
  const lines: string[] = [];
  let used = Buffer.byteLength(NEWS);
  for (const task of tasks) {
    const messages = since(task.id, task.toldId);
    const asked = messages.filter((m) => !m.fromMe).at(-1);
    const answer = messages.at(-1);
    const line = [
      `- "${task.title}", ${envelopeStamp(new Date(task.last.atMs))}, ${messages.length} message${messages.length === 1 ? "" : "s"}.`,
      asked ? `They wrote ${quoted(asked)}.` : "",
      answer?.fromMe ? `You answered ${quoted(answer)}.` : "You have not answered it yet.",
    ]
      .filter(Boolean)
      .join(" ");
    used += Buffer.byteLength(line) + 1;
    if (lines.length > 0 && used > NEWS_BYTES) break;
    lines.push(line);
  }
  if (lines.length === 0) return null;
  const more = tasks.length - lines.length;
  return [
    NEWS,
    ...lines,
    `${more > 0 ? `And ${more} more. ` : ""}\`tasks\` with a name gives everything said in it.`,
  ].join("\n");
}

/** The tasks still open, for a turn that starts with nothing before it. */
export function openTasksLine(tasks: readonly StoredTask[]): string | null {
  const open = tasks.filter((t) => t.closedMs === null);
  if (open.length === 0) return null;
  const names = open.slice(0, LISTED).map((t) => `"${t.title}"`);
  return `Tasks open with this person on your website: ${names.join(", ")}${open.length > LISTED ? ` and ${open.length - LISTED} more` : ""}. \`tasks\` with a name gives everything said in it.`;
}

/** What a turn in a task is told of where it is. */
export const taskChannelNote = (title: string): string =>
  [
    `Channel: a task on your website, called "${title}": a window of its own beside your conversation with this same person. Same you, same person, and everything you know of them, their files, your tools and your notes are the same here. Only the thread is separate, so this window can stay on one thing.`,
    "What is said in your conversation with them is not shown here beyond the few lines a new task opens with. Look it up (`topics`, your message search) when this seems to go on from something, before asking them to say it again. That conversation is told in brief what happens here, so there is no need to pass it on.",
    "A reminder you set goes to the conversation, on their phone, so write it to make sense there. A print or anything else that needs someone's go-ahead is approved in Messages, not here.",
  ].join(" ");

/** What a turn nobody's message started is told, when it wakes in a task. */
export const taskWakeNote = (title: string, open: boolean): string =>
  `[You are in the task "${title}" on your website, a window of its own with this person, and what you write goes there. ${
    open
      ? "They have the site open."
      : 'They do not have the site open now, so they will find it when they come back. If they are waiting for this, also text them a line with send_message and where: "messages".'
  }]`;
