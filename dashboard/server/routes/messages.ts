import { Hono } from "hono";
import type { ChatDb } from "../../../src/imessage/db.ts";
import { getRecentMessages } from "../../../src/imessage/history.ts";
import { sendMessage } from "../../../src/imessage/send.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { chatIdFromKey, isGroupSession, isSmsSession } from "../../../src/sessions/key.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import type { SmsStore } from "../../../src/sms/store.ts";
import { personLabel } from "../services/labels.ts";
import type { SmsSendFn } from "../services/smsSender.ts";
import type { ChatLine } from "../types.ts";

type Deps = {
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  /**
   * The text-message line. A session on it has no rows in chat.db, so
   * without this its history read as empty and "send as assistant" handed a
   * Twilio conversation to iMessage.
   */
  sms?: { store: SmsStore; sender: () => Promise<SmsSendFn | null> } | null;
};

export function messagesRoutes(deps: Deps): Hono {
  const app = new Hono();

  app.get("/:key/history", (c) => {
    const key = decodeURIComponent(c.req.param("key"));
    const rec = deps.state.getSession(key);
    if (!rec) return c.json({ error: "session not found" }, 404);
    const limit = Math.min(500, Number.parseInt(c.req.query("limit") ?? "100", 10));
    if (isSmsSession(key)) {
      if (!deps.sms) return c.json({ lines: [] });
      const rows = deps.sms.store.threadPage(chatIdFromKey(key), Number.MAX_SAFE_INTEGER, limit);
      const smsLines: ChatLine[] = rows.map((r) => ({
        rowId: r.id,
        timestampMs: r.atMs,
        fromHandle: r.fromHandle,
        fromLabel: r.fromMe ? "You" : personLabel(r.fromHandle, deps.contacts),
        fromMe: r.fromMe,
        text: r.body,
      }));
      return c.json({ lines: smsLines });
    }
    const beforeRowId = Number.parseInt(c.req.query("beforeRowId") ?? "9999999999", 10);
    const lines = getRecentMessages(deps.chatDb, rec.chatGuid, beforeRowId, limit);
    const chatLines: ChatLine[] = lines.map((l) => ({
      rowId: l.rowId,
      timestampMs: l.timestampMs,
      fromHandle: l.fromHandle,
      fromLabel: l.fromMe ? "You" : personLabel(l.fromHandle, deps.contacts),
      fromMe: l.fromMe,
      text: l.text,
    }));
    return c.json({ lines: chatLines });
  });

  app.post("/:key/send", async (c) => {
    const key = decodeURIComponent(c.req.param("key"));
    const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
    if (!body?.text || !body.text.trim()) return c.json({ error: "text required" }, 400);
    const rec = deps.state.getSession(key);
    if (!rec) return c.json({ error: "session not found" }, 404);
    const isGroup = isGroupSession(key);
    if (isSmsSession(key)) {
      // Addressed by the session's own chat guid (`sms:<id>`): the line the
      // conversation is on is the line the text goes out on.
      const send = deps.sms ? await deps.sms.sender() : null;
      if (!send) return c.json({ error: "the text-message line cannot send just now" }, 503);
      const res = await send({ chatGuid: `sms:${chatIdFromKey(key)}`, isGroup, text: body.text });
      console.log(
        `[dashboard] manual-send key=${key} chars=${body.text.length} ok=${res.sent > 0} line=sms`,
      );
      if (res.sent === 0) {
        return c.json({ error: res.errors.join("; ") || "nothing was sent" }, 502);
      }
      deps.state.noteToolSend(key);
      return c.json({ ok: true });
    }
    const to = isGroup ? rec.chatGuid : chatIdFromKey(key);
    const res = await sendMessage({ to, isGroup, text: body.text });
    console.log(`[dashboard] manual-send key=${key} chars=${body.text.length} ok=${res.ok}`);
    if (!res.ok) return c.json({ error: res.error ?? "send failed" }, 500);
    return c.json({ ok: true });
  });

  return app;
}
