import type { ChatDb } from "../../../src/imessage/db.ts";
import { searchMessages } from "../../../src/imessage/search.ts";
import { taskOf } from "../../../src/sessions/key.ts";
import { shownSignIn } from "../../../src/util/sign-in-text.ts";
import type { StoredFile } from "../../../src/webchat/files.ts";
import { PastTurns } from "../../../src/webchat/past-turns.ts";
import type { WebChatStore, WebMessage } from "../../../src/webchat/store.ts";
import { kindOf, mimeOf } from "../services/fileTypes.ts";
import { type Attachments, attachmentUrl } from "./attachments.ts";
import type { Conversation } from "./conversation.ts";
import { type Text, type TextFile, readTexts } from "./texts.ts";
import type { ChatFile, ChatMessage, ChatPage, SearchHit, Speaker } from "./types.ts";

/**
 * A person's conversation as one thread: their texts from Messages and what
 * was said on the website, in the order they happened. A task is read the same
 * way under its own key, and has no texts.
 */

/** Read past the end of a page, so messages sharing its last moment stay together. */
const TIE_ROOM = 20;
const AROUND = 15;
const SEARCH_HITS = 40;

export const fileOf = (name: string, bytes: number | null, url: string | null): ChatFile => {
  const kind = kindOf(name);
  return { name, kind: kind === "other" ? "file" : kind, mime: mimeOf(name), bytes, url };
};

export const websiteFileUrl = (guid: string, index: number) => `/files/website/${guid}/${index}`;

const speaker = (handle: string | null): Speaker => (handle === null ? "edmund" : "you");
const byTime = (a: ChatMessage, b: ChatMessage) => a.atMs - b.atMs;

export class Timeline {
  private readonly turns: PastTurns;

  constructor(
    private readonly chatDb: ChatDb,
    private readonly store: WebChatStore,
    private readonly attachments: Attachments,
  ) {
    this.turns = new PastTurns(store.db);
  }

  latest(of: Conversation, limit: number): ChatMessage[] {
    return this.page(of, undefined, limit).messages;
  }

  page(of: Conversation, beforeMs: number | undefined, limit: number): ChatPage {
    const all = this.read(of, { beforeMs, limit: limit + TIE_ROOM });
    let start = Math.max(0, all.length - limit);
    while (start > 0 && all[start - 1]!.atMs === all[start]!.atMs) start--;
    const messages = all.slice(start);
    const first = messages[0]?.atMs;
    const until = beforeMs ?? Number.MAX_SAFE_INTEGER;
    return {
      messages,
      before: start > 0 ? messages[0]!.atMs : null,
      turns: first === undefined ? [] : this.turns.between(of.sessionKey, first, until),
    };
  }

  /** A moment in the conversation, with what was said either side of it. */
  around(of: Conversation, atMs: number): ChatMessage[] {
    return [
      ...this.read(of, { beforeMs: atMs + 1, limit: AROUND }),
      ...this.read(of, { afterMs: atMs + 1, limit: AROUND }),
    ];
  }

  /** The latest `limit` messages of some stretches, and of what was written about `id`. */
  within(
    of: Conversation,
    spans: ReadonlyArray<readonly [number, number]>,
    id: string,
    limit: number,
  ): ChatMessage[] {
    const found = new Map<string, ChatMessage>();
    for (const [from, to] of [...spans].reverse()) {
      if (found.size >= limit) break;
      for (const m of this.read(of, { sinceMs: from, beforeMs: to + 1, limit })) {
        found.set(m.id, m);
      }
    }
    for (const m of this.about(of, id, limit)) found.set(m.id, m);
    return [...found.values()].sort(byTime).slice(-limit);
  }

  about(of: Conversation, id: string, limit: number): ChatMessage[] {
    return this.store.about(of.sessionKey, id, limit).map(fromWebsite);
  }

  search(of: Conversation, query: string): SearchHit[] {
    const { hits } = searchMessages(this.chatDb, {
      chatGuids: of.chatGuids,
      query,
      limit: SEARCH_HITS,
    });
    return hits.map((h) => ({
      id: h.msgGuid,
      atMs: h.timestampMs,
      from: h.fromMe ? "edmund" : "you",
      text: h.fromMe ? shownSignIn(h.text) : h.text,
      task: taskOf(this.store.find(h.msgGuid)?.sessionKey ?? ""),
    }));
  }

  private read(
    of: Conversation,
    w: { beforeMs?: number; sinceMs?: number; afterMs?: number; limit: number },
  ): ChatMessage[] {
    const texts = readTexts(this.chatDb, { chatGuids: of.chatGuids, ...w }).map((t) =>
      fromText(t, (f) =>
        this.attachments.isHere(of, { ...f, atMs: t.atMs, fromEdmund: t.handle === null }),
      ),
    );
    const { sinceMs = 0 } = w;
    const written = (
      w.afterMs === undefined
        ? this.store.page(of.sessionKey, w.beforeMs ?? Number.MAX_SAFE_INTEGER, w.limit)
        : this.store.pageAfter(of.sessionKey, w.afterMs, w.limit)
    )
      .filter((m) => m.atMs >= sinceMs)
      .map(fromWebsite);
    const all = [...texts, ...written].sort(byTime);
    return w.afterMs === undefined ? all.slice(-w.limit) : all.slice(0, w.limit);
  }
}

function fromText(t: Text, isHere: (file: TextFile) => boolean): ChatMessage {
  return {
    id: t.guid,
    clientId: null,
    atMs: t.atMs,
    from: speaker(t.handle),
    text: t.handle === null ? shownSignIn(t.text) : t.text,
    format: "plain",
    medium: "messages",
    files: t.files.map((f) =>
      fileOf(f.name, f.bytes || null, isHere(f) ? attachmentUrl(f.id) : null),
    ),
    reactions: t.reactions.map((r) => ({ label: r.glyph, mine: r.handle !== null })),
    replyTo: t.replyTo && { from: speaker(t.replyTo.handle), text: shownSignIn(t.replyTo.text) },
    about: null,
  };
}

export function fromWebsite(m: WebMessage): ChatMessage {
  return {
    id: m.guid,
    clientId: m.clientId,
    atMs: m.atMs,
    from: m.fromMe ? "edmund" : "you",
    text: m.body,
    format: m.fromMe ? "markdown" : "plain",
    medium: "website",
    files: m.files.map((f: StoredFile, i) => fileOf(f.name, f.bytes, websiteFileUrl(m.guid, i))),
    reactions: [],
    replyTo: null,
    about: m.about,
  };
}
