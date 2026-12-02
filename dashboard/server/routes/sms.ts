import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { Config } from "../../../src/config/config.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import {
  type AdmitDeps,
  type AdmitResult,
  admitAndRelease,
} from "../../../src/mcp/tools/sms-line.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import { resolveTwilioCreds } from "../../../src/sms/creds.ts";
import {
  type SmsMedia,
  downloadMedia,
  mediaNoun,
  parseMessageMedia,
  sdkConversationMediaApi,
  sdkMessageMediaFetcher,
} from "../../../src/sms/media.ts";
import { smsChatGuidFor, smsGroupKeyFor, smsKeyFor } from "../../../src/sms/session.ts";
import type { HeldText, SmsStore } from "../../../src/sms/store.ts";
import { type SmsSendFn, lazySmsSender } from "../services/smsSender.ts";
import type {
  SmsHeldSender,
  SmsMediaItem,
  SmsPerson,
  SmsThread,
  SmsThreadMessage,
  SmsThreadsResponse,
} from "../types.ts";

/**
 * The text-message line as conversations: what the Texts page reads.
 *
 * iMessage has Messages.app on this Mac. The SMS line has nothing: its
 * conversations live in Twilio and in `sms_messages`, and until this page
 * the only way to read one was a query. Everything here is from the
 * assistant's side of the line, as Messages would show its own account:
 * what it sent is "from me".
 *
 * A text typed here goes out through the same sender the daemon and the
 * tools use (consent, segmenting, the spend ledger, the transcript), so the
 * assistant sees it in the conversation's history as something it said.
 */

/** Where a message's attachments come from. A test has no Twilio. */
export type SmsMediaSource = {
  list: (conversationSid: string, messageSid: string) => Promise<SmsMedia[]>;
  /** The local path of one item, downloading it when it is not there yet. */
  path: (conversationSid: string, media: SmsMedia) => Promise<string | null>;
};

type SendFn = SmsSendFn;

type Deps = {
  config: Config;
  /** Null when the line is off: every route then says so. */
  store: SmsStore | null;
  state: StateStore;
  crons: CronStore;
  contacts: ContactBook;
  /** A name the assistant was told for a number nobody saved. */
  learnedName?: (handle: string) => string | null;
  /** A fixed sender, for a test. */
  send?: SendFn | null;
  /** The process's shared sender (services/smsSender.ts). Defaults to one of its own. */
  sender?: () => Promise<SendFn | null>;
  media?: SmsMediaSource | null;
  admit?: (handle: string, deps: AdmitDeps) => Promise<AdmitResult>;
};

/** The marks the transcript leaves where an attachment was (src/sms/channel.ts, sender.ts, held.ts). */
const ATTACHMENT_MARK = /\[(photo|video|voice memo|contact card|file|photo or other attachment)\]/g;
const MAX_TEXT_CHARS = 4_000;
const PAGE_MAX = 200;

/** Split a transcript body into what was said and how many attachments came with it. */
export function splitBody(body: string): { text: string; attachments: number } {
  let attachments = 0;
  const text = body
    .replace(ATTACHMENT_MARK, () => {
      attachments++;
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  return { text, attachments };
}

function prettyPhone(handle: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(handle);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : handle;
}

export function smsRoutes(deps: Deps): Hono {
  const app = new Hono();
  const { config, contacts } = deps;
  const dataDir = config.paths.data_dir;
  const mediaDir = join(dataDir, "sms-media");

  // identity.names is what the assistant answers to, usually lower case.
  const rawName = config.identity.names[0] ?? "assistant";
  const lineName = rawName.charAt(0).toUpperCase() + rawName.slice(1);

  const nameOf = (handle: string): string | null =>
    contacts.displayName(handle) ?? deps.learnedName?.(handle) ?? null;
  const person = (handle: string): SmsPerson => ({
    handle,
    name: nameOf(handle) ?? prettyPhone(handle),
    named: nameOf(handle) !== null,
  });

  // The real sender and media source need Twilio credentials, which are
  // resolved once, on first use: a dashboard with the line off never asks.
  let credsOnce: ReturnType<typeof resolveTwilioCreds> | null = null;
  const creds = async () => {
    credsOnce ??= resolveTwilioCreds();
    return (await credsOnce)?.creds ?? null;
  };
  const lazySender = deps.sender ?? lazySmsSender(config, deps.store);
  const sender = async (): Promise<SendFn | null> =>
    deps.send !== undefined ? deps.send : lazySender();
  let mediaOnce: SmsMediaSource | null = null;
  const media = async (): Promise<SmsMediaSource | null> => {
    if (deps.media !== undefined) return deps.media;
    if (mediaOnce) return mediaOnce;
    const c = await creds();
    if (!c) return null;
    const fetchMedia = sdkMessageMediaFetcher(c);
    const api = sdkConversationMediaApi(c);
    mediaOnce = {
      list: async (conversationSid, messageSid) =>
        parseMessageMedia(await fetchMedia(conversationSid, messageSid)),
      path: async (conversationSid, m) => {
        // Named by Twilio's media id, so a file fetched once (by this page or
        // by the turn that received it) is found again.
        const have = existsSync(mediaDir)
          ? readdirSync(mediaDir).find((f) => f.startsWith(`${m.sid}.`))
          : undefined;
        if (have) return join(mediaDir, have);
        const chatServiceSid = await api.chatServiceSid(conversationSid);
        return downloadMedia({ creds: c, chatServiceSid, media: m, destDir: mediaDir });
      },
    };
    return mediaOnce;
  };
  // What a message carried does not change, so one lookup per message serves
  // every later request for it.
  const mediaLists = new Map<string, SmsMedia[]>();

  /** Is this a conversation the line has: a room it is in, or a person it has a tie to? */
  const knownThread = (store: SmsStore, id: string): "dm" | "group" | null => {
    if (id.startsWith("CH")) return store.groupInfo(id) ? "group" : null;
    if (!/^\+?\d{8,15}$/.test(id)) return null;
    const known =
      store.lastMessageMs(id) !== null ||
      store.conversationForDm(id) !== null ||
      store.admission(id) !== null ||
      store.groupMates(id).length > 0;
    return known ? "dm" : null;
  };

  const threadOf = (
    store: SmsStore,
    id: string,
    last?: { lastAtMs: number; lastBody: string; lastFromMe: boolean; count: number },
  ): SmsThread => {
    const isGroup = id.startsWith("CH");
    const group = isGroup ? store.groupInfo(id) : null;
    const participants = (isGroup ? (group?.participants ?? []) : [id]).map(person);
    const title = isGroup
      ? (group?.friendlyName ??
        // First names for people who have one; a bare number stays whole.
        participants
          .map((p) => (p.named ? p.name.split(/\s+/)[0] : p.name))
          .join(", "))
      : participants[0]!.name;
    const parsed = last ? splitBody(last.lastBody) : null;
    const preview = !parsed
      ? ""
      : parsed.text ||
        (parsed.attachments > 1 ? `${parsed.attachments} attachments` : "Attachment");
    return {
      id,
      kind: isGroup ? "group" : "dm",
      title: title || prettyPhone(id),
      participants,
      lastAtMs: last?.lastAtMs ?? 0,
      preview,
      lastFromMe: last?.lastFromMe ?? false,
      count: last?.count ?? 0,
    };
  };

  app.get("/threads", async (c) => {
    const store = deps.store;
    if (!store) {
      const off: SmsThreadsResponse = {
        enabled: false,
        line: { number: "", name: lineName, canSend: false },
        threads: [],
        held: [],
      };
      return c.json(off);
    }
    const withText = store.listThreads();
    const seen = new Set(withText.map((t) => t.conversation));
    const threads = withText.map((t) => threadOf(store, t.conversation, t));
    // A room nobody has spoken in since it was first seen still exists.
    for (const g of store.listGroups()) {
      if (!seen.has(g.conversationSid)) threads.push(threadOf(store, g.conversationSid));
    }

    const bySender = new Map<string, HeldText[]>();
    for (const t of store.held()) {
      const list = bySender.get(t.handle);
      if (list) list.push(t);
      else bySender.set(t.handle, [t]);
    }
    const held: SmsHeldSender[] = [...bySender.entries()].map(([handle, texts]) => ({
      person: person(handle),
      texts: texts.map((t) => {
        const parsed = splitBody(t.body);
        return {
          atMs: t.atMs,
          text: parsed.text,
          // A held text with no words carried something; what is not known
          // until it is released.
          attachment: !parsed.text,
        };
      }),
    }));

    const body: SmsThreadsResponse = {
      enabled: true,
      line: {
        number: config.sms.from ?? "",
        name: lineName,
        canSend: (await sender()) !== null,
      },
      threads,
      held,
    };
    return c.json(body);
  });

  app.get("/threads/:id/messages", (c) => {
    const store = deps.store;
    if (!store) return c.json({ error: "the text-message line is off" }, 404);
    const id = decodeURIComponent(c.req.param("id"));
    if (!knownThread(store, id)) return c.json({ error: "no such conversation" }, 404);
    const limit = Math.max(
      1,
      Math.min(PAGE_MAX, Number.parseInt(c.req.query("limit") ?? "80", 10) || 80),
    );
    const before = Number.parseInt(c.req.query("before") ?? "", 10);
    const beforeId = Number.isFinite(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
    // One more than asked for says whether there is an earlier page.
    const rows = store.threadPage(id, beforeId, limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(1) : rows;
    const messages: SmsThreadMessage[] = page.map((r) => {
      const parsed = splitBody(r.body);
      return {
        id: r.id,
        atMs: r.atMs,
        fromMe: r.fromMe,
        from: r.fromMe ? null : person(r.fromHandle),
        text: parsed.text,
        // Only a Conversations message (IM…) has files to fetch; a DM text
        // sent through the Messages API (SM…) never does.
        attachments: r.messageSid?.startsWith("IM") ? parsed.attachments : 0,
      };
    });
    return c.json({ messages, hasMore });
  });

  /** The Twilio conversation a transcript row belongs to, or null. */
  const mediaTarget = (
    store: SmsStore,
    rowId: number,
  ): { conversationSid: string; messageSid: string } | null => {
    const row = store.threadRow(rowId);
    if (!row?.messageSid?.startsWith("IM")) return null;
    const conversationSid = row.conversation.startsWith("CH")
      ? row.conversation
      : store.conversationForDm(row.conversation);
    return conversationSid ? { conversationSid, messageSid: row.messageSid } : null;
  };
  const listFor = async (target: { conversationSid: string; messageSid: string }) => {
    const hit = mediaLists.get(target.messageSid);
    if (hit) return hit;
    const source = await media();
    if (!source) return null;
    const list = await source.list(target.conversationSid, target.messageSid);
    mediaLists.set(target.messageSid, list);
    return list;
  };

  app.get("/media/:rowId", async (c) => {
    const store = deps.store;
    if (!store) return c.json({ error: "the text-message line is off" }, 404);
    const target = mediaTarget(store, Number.parseInt(c.req.param("rowId"), 10));
    if (!target) return c.json({ items: [] });
    const list = await listFor(target).catch(() => null);
    if (!list) return c.json({ error: "attachments are not reachable just now" }, 502);
    const items: SmsMediaItem[] = list.map((m, index) => ({
      index,
      contentType: m.contentType,
      kind: mediaNoun(m),
      filename: m.filename,
    }));
    return c.json({ items });
  });

  app.get("/media/:rowId/:index", async (c) => {
    const store = deps.store;
    if (!store) return c.json({ error: "the text-message line is off" }, 404);
    const target = mediaTarget(store, Number.parseInt(c.req.param("rowId"), 10));
    const index = Number.parseInt(c.req.param("index"), 10);
    if (!target || !Number.isInteger(index) || index < 0) {
      return c.json({ error: "no such attachment" }, 404);
    }
    const list = await listFor(target).catch(() => null);
    const item = list?.[index];
    const source = await media();
    if (!item || !source) return c.json({ error: "no such attachment" }, 404);
    const path = await source.path(target.conversationSid, item);
    if (!path) return c.json({ error: "the attachment could not be fetched" }, 502);
    const type = item.contentType.toLowerCase().split(";")[0]!.trim();
    // Shown in the page only when it is a picture, a sound or a film. Anything
    // else a stranger can send (HTML, SVG, a contact card) is a download.
    const inline = /^(image\/(jpeg|png|gif|webp|heic|heif)|audio\/|video\/)/.test(type);
    return new Response(Bun.file(path), {
      headers: {
        "Content-Type": inline ? type : "application/octet-stream",
        "Content-Disposition": inline ? "inline" : "attachment",
        "Cache-Control": "private, max-age=86400",
      },
    });
  });

  app.post("/threads/:id/send", async (c) => {
    const store = deps.store;
    if (!store) return c.json({ error: "the text-message line is off" }, 404);
    const id = decodeURIComponent(c.req.param("id"));
    const kind = knownThread(store, id);
    // Only into a conversation the line already has. A new number is opened
    // by letting it in, which is a decision of its own.
    if (!kind) return c.json({ error: "no such conversation" }, 404);
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return c.json({ error: "text required" }, 400);
    if (text.length > MAX_TEXT_CHARS) {
      return c.json(
        { error: `too long (${text.length} characters, limit ${MAX_TEXT_CHARS})` },
        400,
      );
    }
    const send = await sender();
    if (!send) {
      return c.json({ error: "Twilio credentials are not available to the dashboard" }, 503);
    }
    const res = await send({ chatGuid: smsChatGuidFor(id), isGroup: kind === "group", text });
    console.log(
      `[dashboard] sms manual-send thread=${kind} chars=${text.length} sent=${res.sent} errors=${res.errors.length}`,
    );
    if (res.sent === 0) {
      return c.json({ error: res.errors.join("; ") || "nothing was sent" }, 502);
    }
    // The conversation has been answered by hand: its record should say so,
    // or the recovery sweep still counts the last text as unanswered.
    deps.state.noteToolSend(kind === "group" ? smsGroupKeyFor(id) : smsKeyFor(id));
    return c.json({ ok: true, sent: res.sent, errors: res.errors });
  });

  app.post("/held/:handle/admit", async (c) => {
    if (!deps.store) return c.json({ error: "the text-message line is off" }, 404);
    const handle = decodeURIComponent(c.req.param("handle"));
    const result = await (deps.admit ?? admitAndRelease)(handle, {
      config,
      dataDir,
      contacts: {
        displayName: (h) => contacts.displayName(h),
        label: (h) => nameOf(h),
      },
      cron: deps.crons,
      by: "dashboard",
    });
    if (!result.ok) return c.json({ error: result.error }, 400);
    console.log(`[dashboard] sms let in handle=${result.handle} released=${result.released}`);
    return c.json(result);
  });

  return app;
}
