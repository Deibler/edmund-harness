import { z } from "zod";
import { formatHistoryLines, lastThatFit } from "../../imessage/history-format.ts";
import { isSubagentSession } from "../../sessions/key.ts";
import { findTopics, topicMessages } from "../../topics/read.ts";
import { keepsTopics } from "../../topics/start.ts";
import { TopicStore } from "../../topics/store.ts";
import { topicInFull, topicLine } from "../../topics/text.ts";
import type { Topic } from "../../topics/types.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const LISTED = 60;
const READ = 200;
/** A long matter is thousands of words; its end says where it stands. */
const SAID_CHARS = 12_000;

const TopicsInput = z.object({
  topic: z
    .string()
    .optional()
    .describe("A topic's name, or a word from it. Leave out to list what is open."),
  finished: z.boolean().default(false).describe("List finished topics too."),
});

const text = (words: string) => ({ content: [{ type: "text" as const, text: words }] });

/**
 * What this person and Edmund have been in the middle of. One tool, so it
 * costs the prompt one description: without a name it lists, with one it reads.
 */
export function topicTools(ctx: ToolContext): ToolDef[] {
  if (isSubagentSession(ctx.sessionKey) || !keepsTopics(ctx.config, ctx.sessionKey)) return [];
  const store = new TopicStore(ctx.dataDir);
  return [
    {
      name: "topics",
      description:
        "What you and this person have been in the middle of, sorted out of your messages for you. Call it when they come back to something, before asking them to explain it again. Without `topic`: what is open and where it stands. With one: what was said about it, word for word.",
      inputSchema: TopicsInput,
      handler: async (raw) => {
        const { topic, finished } = TopicsInput.parse(raw);
        const topics = store.list(ctx.sessionKey, READ);
        if (topics.length === 0) {
          return text("No topics have been sorted out of this conversation yet.");
        }
        if (topic) return text(oneTopic(ctx, topics, topic));
        const open = topics.filter((t) => finished || t.state !== "finished");
        return text(listOf(open) || "Nothing is open.");
      },
    },
  ];
}

const listOf = (topics: Topic[]): string =>
  topics
    .slice(0, LISTED)
    .map((t) => `- ${topicLine(t, Date.now())}`)
    .join("\n");

function oneTopic(ctx: ToolContext, topics: Topic[], called: string): string {
  const [topic, ...others] = findTopics(topics, called);
  if (!topic) {
    return `No topic is called "${called}". The latest ones:\n${listOf(topics.slice(0, 15))}`;
  }
  if (others.length > 0) {
    return `"${called}" could be any of these; ask for one by its name:\n${listOf([topic, ...others])}`;
  }
  const messages = topicMessages(ctx.chatDb, ctx.chatGuids, topic);
  const { kept, left } = lastThatFit(formatHistoryLines(messages, ctx.contacts), SAID_CHARS);
  return [
    topicInFull(topic, Date.now()),
    "",
    left > 0 ? `What was said (${left} earlier messages left out):` : "What was said:",
    ...kept,
  ].join("\n");
}
