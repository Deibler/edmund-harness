import { Hono } from "hono";
import { MISSING, UNCLEAR } from "./answers.ts";
import type { ChatEnv } from "./deps.ts";
import type { ChatParts } from "./parts.ts";

/** Longer than this is a document, and goes in the conversation as a file. */
const MOST_CHARS = 8_000;

/** The jobs of whoever is signed in: watched, spoken in and stopped. */
export function jobRoutes({ jobs }: ChatParts): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();

  app.get("/jobs/:id", (c) => {
    const { sessionKey } = c.get("device");
    const read = jobs.read(sessionKey, c.req.param("id"), c.req.query("seen"));
    return read ? c.json(read) : c.json(MISSING, 404);
  });

  app.post("/jobs/:id/posts", async (c) => {
    const { sessionKey } = c.get("device");
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return c.json(UNCLEAR, 400);
    if (text.length > MOST_CHARS) {
      return c.json({ error: "That is too long for here. Send it in the conversation." }, 400);
    }
    return jobs.post(sessionKey, c.req.param("id"), text)
      ? c.json({ ok: true })
      : c.json(MISSING, 404);
  });

  app.post("/jobs/:id/stop", async (c) => {
    const { sessionKey } = c.get("device");
    const body = (await c.req.json().catch(() => ({}))) as { helper?: unknown };
    const helper = body.helper ?? null;
    if (helper !== null && typeof helper !== "string") return c.json(UNCLEAR, 400);
    return jobs.stop(sessionKey, c.req.param("id"), helper)
      ? c.json({ ok: true })
      : c.json(MISSING, 404);
  });

  return app;
}
