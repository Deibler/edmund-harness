import { Hono } from "hono";
import { fileInSlot } from "../../../src/webchat/files.ts";
import { isTaskId } from "../../../src/webchat/tasks.ts";
import { UNCLEAR } from "./answers.ts";
import { conversationOf, personName } from "./conversation.ts";
import type { ChatEnv } from "./deps.ts";
import { limit } from "./guard.ts";
import type { ChatParts } from "./parts.ts";
import { tasksOf } from "./task-list.ts";
import { topicsOf } from "./topic-list.ts";
import type { About, StartData, Uploaded } from "./types.ts";
import { receiveUpload } from "./uploads.ts";

const FIRST_PAGE = 50;
const FILES_AT_ONCE = 10;
const MINUTE = 60_000;

/** Opening the site, and writing to Edmund from it. */
export function ownRoutes(p: ChatParts): Hono<ChatEnv> {
  const { deps, jobs, timeline, work } = p;
  const { room } = p.previews;
  const { webchat } = deps.config;
  const uploadBytes = webchat.max_upload_mb * 1024 * 1024;
  const app = new Hono<ChatEnv>();
  const perDevice = (max: number) => limit(max, MINUTE, (c) => c.get("device").id);

  app.get("/start", (c) => {
    const { sessionKey } = c.get("device");
    const start: StartData = {
      name: personName(deps, sessionKey),
      welcomed: deps.access.isWelcomed(sessionKey),
      page: timeline.page(conversationOf(deps, sessionKey), undefined, FIRST_PAGE),
      tasks: tasksOf(p.tasks, sessionKey),
      work: work.list(sessionKey),
      topics: topicsOf(deps, sessionKey),
      closed: p.closed.of(sessionKey),
      limits: { uploadBytes, messageChars: webchat.max_message_chars },
    };
    return c.json(start);
  });

  app.post("/welcomed", (c) => {
    deps.access.setWelcomed(c.get("device").sessionKey);
    return c.json({ ok: true });
  });

  /** What a message was written from, by its own name for it; null for the conversation itself. */
  const aboutFor = (sessionKey: string, raw: unknown): About | null => {
    const { kind, id } = (raw ?? {}) as { kind?: unknown; id?: unknown };
    if (typeof id !== "string") return null;
    const [as, found] =
      kind === "agent"
        ? (["agent", work.item(sessionKey, id)] as const)
        : kind === "job"
          ? (["job", jobs.find(sessionKey, id)] as const)
          : (["topic", deps.topics.get(sessionKey, id)] as const);
    return found && { kind: as, id, title: found.title };
  };

  /** The window a request names; null for the conversation, undefined for no such name. */
  const taskIn = ({ task }: { task?: unknown }): string | null | undefined =>
    task === undefined || task === null ? null : isTaskId(task) ? task : undefined;

  // --- writing ---

  app.post("/messages", perDevice(40), async (c) => {
    const { sessionKey } = c.get("device");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const clientId = String(body.id ?? "");
    const ids = Array.isArray(body.files) ? body.files.map(String) : [];
    const task = taskIn(body);
    if (!/^[\w-]{8,64}$/.test(clientId) || ids.length > FILES_AT_ONCE || task === undefined) {
      return c.json({ error: "That could not be sent." }, 400);
    }
    const files = ids.map((id) => fileInSlot(deps.dataDir, sessionKey, id));
    if (files.includes(null)) return c.json({ error: "A file is missing. Attach it again." }, 400);
    const result = await deps.door.submit({
      sessionKey,
      task,
      clientId,
      text: String(body.text ?? ""),
      files: files.filter((f) => f !== null),
      about: aboutFor(sessionKey, body.about),
    });
    return result.ok
      ? c.json({ id: result.id })
      : c.json({ error: result.error }, result.status as 400);
  });

  app.post("/stop", perDevice(40), async (c) => {
    const task = taskIn((await c.req.json().catch(() => ({}))) as { task?: unknown });
    if (task === undefined) return c.json(UNCLEAR, 400);
    return c.json({ stopped: await deps.door.stop(c.get("device").sessionKey, task) });
  });

  const perPerson = limit(40, MINUTE, (c) => c.get("device").sessionKey);
  app.post("/uploads", perPerson, async (c) => {
    const { sessionKey } = c.get("device");
    const tooBig = () => c.json({ error: `Files can be up to ${webchat.max_upload_mb} MB.` }, 413);
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > uploadBytes) return tooBig();
    if (!c.req.raw.body) return c.json({ error: "The file was empty." }, 400);
    room.tidy(sessionKey, () => deps.store.fileSlots(sessionKey));
    const settle = room.take(sessionKey, length || uploadBytes);
    if (!settle) {
      return c.json({ error: "There is no room for more files here. Send it in Messages." }, 507);
    }
    let name = "file";
    try {
      name = decodeURIComponent(c.req.header("x-file-name") ?? "") || name;
    } catch {
      // A name that does not decode is not worth refusing the file over.
    }
    let saved: Uploaded | null = null;
    try {
      const to = { dataDir: deps.dataDir, sessionKey, name, maxBytes: uploadBytes };
      saved = await receiveUpload(c.req.raw.body, to);
    } finally {
      settle(saved?.bytes ?? 0);
    }
    return saved ? c.json(saved) : tooBig();
  });

  return app;
}
