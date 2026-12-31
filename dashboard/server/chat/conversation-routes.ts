import { Hono } from "hono";
import { PAGE } from "./answers.ts";
import { ChangeClock } from "./clock.ts";
import { conversationOf } from "./conversation.ts";
import type { ChatEnv } from "./deps.ts";
import { limit, numberIn } from "./guard.ts";
import { type LiveParts, openLive } from "./live.ts";
import { OpenPages } from "./open-pages.ts";
import type { ChatParts } from "./parts.ts";
import { searchesInTurn } from "./searches.ts";

/** Reading the conversation of whoever is signed in. */
export function conversationRoutes(p: ChatParts): Hono<ChatEnv> {
  const { deps, timeline } = p;
  const app = new Hono<ChatEnv>();
  const clock = new ChangeClock([deps.chatDb.db, deps.store.db]);
  const pages = new OpenPages(timeline, clock);
  const parts: LiveParts = { ...p, clock, pages };
  const search = searchesInTurn(timeline);

  app.get("/messages", (c) => {
    const conversation = conversationOf(deps, c.get("device").sessionKey);
    const around = numberIn(c.req.query("around"));
    if (around)
      return c.json({ messages: timeline.around(conversation, around), before: null, turns: [] });
    return c.json(timeline.page(conversation, numberIn(c.req.query("before")), PAGE));
  });

  app.get(
    "/search",
    limit(60, 60_000, (c) => c.get("device").sessionKey),
    async (c) => {
      const query = (c.req.query("q") ?? "").trim().slice(0, 200);
      const conversation = conversationOf(deps, c.get("device").sessionKey);
      return c.json({ items: query ? await search(conversation, query) : [] });
    },
  );

  app.get("/live", (c) => {
    const device = c.get("device");
    if (pages.isFull(device.sessionKey)) {
      return c.json({ error: "Too many pages are open." }, 429);
    }
    return openLive(parts, device, c.req.raw.signal);
  });

  return app;
}
