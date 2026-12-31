import { basename } from "node:path";
import { Hono } from "hono";
import { conversationKey } from "../../../src/sessions/key.ts";
import { conversationOf } from "./conversation.ts";
import type { ChatEnv } from "./deps.ts";
import { numberIn } from "./guard.ts";
import type { ChatParts } from "./parts.ts";
import { serveFile, serveOptions } from "./serve-file.ts";

/** The files in the conversation of whoever is signed in: from Messages, from here, and from their jobs. */
export function fileRoutes({ deps, attachments, previews, jobs }: ChatParts): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();

  app.get("/text/:id", async (c) => {
    const { sessionKey } = c.get("device");
    const conversation = conversationOf(deps, sessionKey);
    const id = numberIn(c.req.param("id"));
    const found = id ? attachments.find(conversation, id) : null;
    const path = found && attachments.locate(conversation, found);
    if (!found || !path) return c.text("not found", 404);
    const { name, fromEdmund } = found;
    return serveFile(c.req.raw, previews, { path, name, sessionKey, fromEdmund }, serveOptions(c));
  });

  app.get("/website/:guid/:index", async (c) => {
    const { sessionKey } = c.get("device");
    const message = deps.store.find(c.req.param("guid"));
    const file =
      message && conversationKey(message.sessionKey) === sessionKey
        ? message.files[Number(c.req.param("index"))]
        : undefined;
    if (!message || !file) return c.text("not found", 404);
    const from = { sessionKey, fromEdmund: message.fromMe };
    return serveFile(c.req.raw, previews, { ...file, ...from }, serveOptions(c));
  });

  app.get("/job/:helper/:index", async (c) => {
    const { sessionKey } = c.get("device");
    const path = jobs.file(sessionKey, c.req.param("helper"), Number(c.req.param("index")));
    if (!path) return c.text("not found", 404);
    const file = { path, name: basename(path), sessionKey, fromEdmund: true };
    return serveFile(c.req.raw, previews, file, serveOptions(c));
  });

  return app;
}
