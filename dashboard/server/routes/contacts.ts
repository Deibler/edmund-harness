import { Hono } from "hono";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import {
  chatIdFromKey,
  isDmSession,
  isSmsSession,
  normalizeHandle,
} from "../../../src/sessions/key.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import type { SmsStore } from "../../../src/sms/store.ts";
import { readConfigRaw, writeConfig } from "../services/configIO.ts";
import { sessionLabel } from "../services/labels.ts";
import type { ContactDto, UnsavedPersonDto } from "../types.ts";

type Deps = {
  state: StateStore;
  contacts: ContactBook;
  sms: SmsStore | null;
  learnedName: (handle: string) => string | null;
  /** The assistant's own addresses (config.self.handles): never a person to name. */
  ownHandles?: string[];
};

/**
 * Everyone the assistant has a conversation with, on either line, whom the
 * operator's books cannot name. A person who is only on the text-message
 * line was in no list anywhere: this is where they are seen and named.
 */
export function unsavedPeople(deps: Deps): UnsavedPersonDto[] {
  const found = new Map<string, UnsavedPersonDto>();
  const own = new Set((deps.ownHandles ?? []).map(normalizeHandle));
  const note = (
    raw: string,
    line: "imessage" | "sms",
    seenIn: string,
    lastSeenMs: number | null,
  ) => {
    // One address can arrive typed ("e:name@…") and plain; they are one person.
    const handle = normalizeHandle(raw);
    if (!handle || own.has(handle) || deps.contacts.displayName(handle) !== null) return;
    const p = found.get(handle) ?? {
      handle,
      learnedName: deps.learnedName(handle),
      lines: [],
      seenIn: [],
      lastSeenMs: null,
    };
    if (!p.lines.includes(line)) p.lines.push(line);
    if (!p.seenIn.includes(seenIn)) p.seenIn.push(seenIn);
    if (lastSeenMs && lastSeenMs > (p.lastSeenMs ?? 0)) p.lastSeenMs = lastSeenMs;
    found.set(handle, p);
  };
  for (const s of deps.state.listSessions()) {
    const sms = isSmsSession(s.sessionKey);
    if (s.isGroup === 1 || (!sms && !isDmSession(s.sessionKey))) continue;
    note(chatIdFromKey(s.sessionKey), sms ? "sms" : "imessage", "DM", s.lastInboundMs || null);
  }
  for (const g of deps.sms?.listGroups() ?? []) {
    const where = sessionLabel(`sms:group:${g.conversationSid}`, { contacts: deps.contacts });
    const last = deps.sms?.lastMessageMs(g.conversationSid) ?? null;
    for (const h of g.participants) note(h, "sms", where, last);
  }
  return [...found.values()].sort((a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0));
}

/**
 * CRUD over the [[contacts]] array in config.toml. The generic config form
 * can't render an editable array-of-objects, so contacts get their own
 * focused UI. Every write goes through writeConfig() so a dated backup
 * is created on every save.
 */
export function contactsRoutes(deps?: Deps): Hono {
  const app = new Hono();

  app.get("/unsaved", (c) => c.json({ people: deps ? unsavedPeople(deps) : [] }));

  function load(): ContactDto[] {
    const raw = readConfigRaw();
    const contacts = (raw.contacts ?? []) as ContactDto[];
    return contacts.map((c) => ({
      name: c.name,
      handles: c.handles ?? [],
      notes: (c as { notes?: string }).notes,
    }));
  }

  app.get("/", (c) => c.json({ contacts: load() }));

  app.put("/", async (c) => {
    const body = (await c.req.json()) as { contacts: ContactDto[] };
    if (!Array.isArray(body.contacts)) {
      return c.json({ error: "contacts array required" }, 400);
    }
    // Validate shape minimally; ConfigSchema.parse in writeConfig will do
    // the strict pass (handles non-empty).
    for (const e of body.contacts) {
      if (!Array.isArray(e.handles) || e.handles.length === 0) {
        return c.json({ error: `contact "${e.name ?? "?"}" must have ≥1 handle` }, 400);
      }
    }
    const current = readConfigRaw();
    const next = { ...current, contacts: body.contacts };
    try {
      const { backupPath } = await writeConfig(next);
      return c.json({ ok: true, backup: backupPath });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  return app;
}
