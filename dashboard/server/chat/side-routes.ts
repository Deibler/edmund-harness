import { Hono } from "hono";
import { asShown, visibleJobs } from "../../../src/cron/visible.ts";
import { isOperatorDm } from "../../../src/security/policy.ts";
import type { SessionKey } from "../../../src/sessions/key.ts";
import { wordsForReminder } from "../../../src/webchat/plain/reminders.ts";
import { MISSING, UNCLEAR } from "./answers.ts";
import { conversationOf } from "./conversation.ts";
import type { ChatEnv } from "./deps.ts";
import { numberIn } from "./guard.ts";
import { listLibrary } from "./library.ts";
import { notesAbout } from "./notes.ts";
import type { ChatParts } from "./parts.ts";
import type { AgentPage, Scheduled, TopicThread } from "./types.ts";

/** Messages shown beside an agent, or in a topic's own thread. */
const THREAD = 60;
/** What can be put away with one press, and how long the name of a thing is. */
const AT_ONCE = 200;
const NAME = 400;

/** Everything beside the conversation: agents, topics, files, reminders and notes. */
export function sideRoutes(p: ChatParts): Hono<ChatEnv> {
  const { deps, timeline, work } = p;
  const app = new Hono<ChatEnv>();

  app.get("/agents/:id", (c) => {
    const { sessionKey } = c.get("device");
    const id = c.req.param("id");
    const agent = work.agentPage(sessionKey, id);
    if (!agent) return c.json(MISSING, 404);
    const messages = timeline.about(conversationOf(deps, sessionKey), id, THREAD);
    return c.json({ ...agent, messages } satisfies AgentPage);
  });

  app.get("/agents/:id/record", (c) => {
    const after = numberIn(c.req.query("after")) ?? 0;
    const record = work.record(c.get("device").sessionKey, c.req.param("id"), after);
    return record ? c.json(record) : c.json(MISSING, 404);
  });

  app.get("/topics/:id", (c) => {
    const { sessionKey } = c.get("device");
    const topic = deps.topics.get(sessionKey, c.req.param("id"));
    if (!topic) return c.json(MISSING, 404);
    const of = conversationOf(deps, sessionKey);
    const messages = timeline.within(of, topic.spans, topic.id, THREAD);
    return c.json({ messages } satisfies TopicThread);
  });

  app.post("/topics/:id", async (c) => {
    const { sessionKey } = c.get("device");
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { closed?: unknown };
    if (typeof body.closed !== "boolean") return c.json(UNCLEAR, 400);
    const done = body.closed
      ? deps.topics.finish(sessionKey, id)
      : deps.topics.reopen(sessionKey, id);
    return done ? c.json({ ok: true }) : c.json(MISSING, 404);
  });

  /** What agents did, and tiles, put away, or taken out again. The names are the browser's own. */
  app.post("/closed", async (c) => {
    const { sessionKey } = c.get("device");
    const body = (await c.req.json().catch(() => ({}))) as { things?: unknown; closed?: unknown };
    const things = Array.isArray(body.things) ? body.things : [];
    const named = things.every((t) => typeof t === "string" && t.length > 0 && t.length <= NAME);
    if (!named || things.length === 0 || things.length > AT_ONCE) return c.json(UNCLEAR, 400);
    if (typeof body.closed !== "boolean") return c.json(UNCLEAR, 400);
    if (body.closed) p.closed.close(sessionKey, things);
    else p.closed.open(sessionKey, things);
    return c.json({ ok: true });
  });

  app.get("/library", async (c) =>
    c.json({ items: await listLibrary(p, conversationOf(deps, c.get("device").sessionKey)) }),
  );

  app.get("/notes", (c) =>
    c.json({ shelves: notesAbout(c.get("device").sessionKey as SessionKey, p.plain) }),
  );

  app.get("/schedules", (c) => {
    const { sessionKey } = c.get("device");
    const words = p.plain.of(sessionKey);
    const operator = isOperatorDm(deps.config, sessionKey);
    const items = visibleJobs(deps.crons, sessionKey).map(
      (job): Scheduled => ({ ...asShown(job), plain: wordsForReminder(words, job, operator) }),
    );
    return c.json({ items });
  });

  return app;
}
