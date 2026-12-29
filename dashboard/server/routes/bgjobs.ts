import { Hono } from "hono";
import type { BgJobStore } from "../../../src/background/store.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { sessionLabel } from "../services/labels.ts";

/**
 * Background tool jobs (`async: true` MCP calls). Exposes the bg_jobs.db
 * rows the daemon writes from scripts/bg-runner.ts. The dashboard previously
 * had no visibility into these — they were a black box until the wake-up
 * cron fired (or didn't).
 */
export function bgJobsRoutes(deps: {
  bgJobs: BgJobStore;
  contacts: ContactBook;
  chatDb: ChatDb;
}): Hono {
  const app = new Hono();
  const labelDeps = { contacts: deps.contacts, chatDb: deps.chatDb };

  app.get("/", (c) => {
    const sessionFilter = c.req.query("session");
    const statusFilter = c.req.query("status");
    const limit = Math.min(500, Number(c.req.query("limit") ?? 100));

    const rows = deps.bgJobs.list({ within: sessionFilter, limit });
    const filtered = statusFilter ? rows.filter((j) => j.status === statusFilter) : rows;

    return c.json({
      jobs: filtered.map((j) => ({
        id: j.id,
        sessionKey: j.sessionKey,
        label: sessionLabel(j.sessionKey, labelDeps),
        sandboxPath: j.sandboxPath,
        toolName: j.toolName,
        argsJson: j.argsJson,
        status: j.status,
        pid: j.pid,
        createdAt: j.createdAt,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        resultPath: j.resultPath,
        resultSummary: j.resultSummary,
        errorText: j.errorText,
        wakeFiredAt: j.wakeFiredAt,
      })),
    });
  });

  app.get("/:id", (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const j = deps.bgJobs.get(id);
    if (!j) return c.json({ error: "not found" }, 404);
    return c.json({
      job: { ...j, label: sessionLabel(j.sessionKey, labelDeps) },
    });
  });

  return app;
}
