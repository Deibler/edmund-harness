import { Hono } from "hono";
import { MISSING, PAGE, UNCLEAR } from "./answers.ts";
import type { ChatEnv } from "./deps.ts";
import { numberIn } from "./guard.ts";
import type { ChatParts } from "./parts.ts";
import { taskConversation } from "./task-list.ts";

/** The windows someone has opened, each about one thing. Writing in one is in own-routes.ts. */
export function taskRoutes({ tasks, timeline }: ChatParts): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();

  app.get("/tasks/:id/messages", (c) => {
    const { sessionKey } = c.get("device");
    const id = c.req.param("id");
    if (tasks.title(sessionKey, id) === null) return c.json(MISSING, 404);
    const before = numberIn(c.req.query("before"));
    return c.json(timeline.page(taskConversation(sessionKey, id), before, PAGE));
  });

  /** Closed, opened again, or read up to now. */
  app.post("/tasks/:id", async (c) => {
    const { sessionKey } = c.get("device");
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { closed?: unknown; seen?: unknown };
    const change =
      typeof body.closed === "boolean"
        ? tasks.setClosed(sessionKey, id, body.closed)
        : body.seen === true
          ? tasks.see(sessionKey, id)
          : null;
    if (change === null) return c.json(UNCLEAR, 400);
    return change ? c.json({ ok: true }) : c.json(MISSING, 404);
  });

  return app;
}
