import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import type { WrappedOverview, WrappedRow } from "../../../dashboard/server/types.ts";
import type { Config } from "../../../src/config/config.ts";
import { sweepDeliveries } from "../../../src/ideation/delivery.ts";
import { DeliveryPaused, editionAudience } from "../../../src/ideation/edition.ts";
import { HOLD_MS } from "../../../src/ideation/pacing.ts";
import { draftDirectory } from "../../../src/ideation/portal.ts";
import { ideationHeaders } from "../../../src/ideation/serve.ts";
import { type SmsSource, sweepSmsDeliveries } from "../../../src/ideation/sms-source.ts";
import { IdeationStore } from "../../../src/ideation/store.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { chatIdFromKey, isGroupSession, isSmsSession } from "../../../src/sessions/key.ts";
import { chatGuidsForSession } from "../../../src/sessions/session-scope.ts";
import { easternDate } from "../../../src/util/clock.ts";
import { savedStudy } from "./checkpoint.ts";
import type { roster } from "./collect.ts";
import { linkText, themes } from "./render.ts";
import { Story } from "./story.ts";

type Run = {
  key: string;
  year: number;
  dir: string;
  args: string[];
  progress: (message: string) => void;
};
type Deps = {
  config: Config;
  contacts: ContactBook;
  chatDb: ChatDb;
  sms?: SmsSource | null;
  label: (key: string) => string;
  onStage?: (message: string) => void;
  // Test seam. The production runner is a separate Bun process so a year
  // of history, local Chrome, and the writer never block the dashboard.
  run?: (run: Run) => Promise<void>;
};

async function runWorker(r: Run) {
  const [action, ...flags] = r.args;
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../scripts/wrapped.ts"),
      action!,
      r.key,
      String(r.year),
      r.dir,
      ...flags,
    ],
    {
      cwd: join(import.meta.dir, "../../.."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let partial = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (partial + value).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith("stage ")) r.progress(line.slice(6));
  }
  const errors = await stderr;
  if ((await child.exited) !== 0) {
    const last = errors.trim().split("\n").pop() ?? "";
    throw new Error(
      last.startsWith("Wrapped: ")
        ? last.slice(9, 320)
        : "Worker stopped. Check the dashboard logs.",
    );
  }
}
type Candidates = ReturnType<typeof roster>;

async function scan(config: Config, year: number) {
  const worker = new Worker(new URL("./roster-worker.ts", import.meta.url));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Candidates>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Wrapped activity check timed out.")), 60000);
      worker.onmessage = (result: MessageEvent<Candidates>) => resolve(result.data);
      worker.onerror = () => reject(new Error("Could not check Wrapped activity."));
      worker.postMessage({ config, year });
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("auto"),
    includeOther: z.boolean().optional(),
    theme: z.enum(["sky", "grooves", "paper"]),
    when: z.enum(["direct", "reply"]),
    direction: z.string().max(400).optional(),
    resume: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("draft"),
    includeOther: z.boolean().optional(),
    direction: z.string().max(400).optional(),
    resume: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("approve"),
    theme: z.enum(["sky", "grooves", "paper"]),
    version: z.string().regex(/^[a-f0-9]{16}$/),
    when: z.enum(["reply", "direct", "now"]),
  }),
  z.object({ action: z.literal("discard") }),
  z.object({ action: z.literal("withdraw") }),
]);

export function wrappedRoutes(deps: Deps) {
  const app = new Hono();
  const { config } = deps;
  const root = config.paths.data_dir;
  const base = (key: string) => draftDirectory(root, key);
  const active = new Map<
    string,
    Pick<WrappedRow, "detail" | "progress" | "reused"> & { state: "building" | "publishing" }
  >();
  const cache = new Map<number, { until: number; result: Promise<Candidates> }>();
  function people(year: number) {
    const now = Date.now();
    for (const [y, c] of cache) if (c.until <= now) cache.delete(y);
    const cached = cache.get(year);
    if (cached) return cached.result;
    const result = scan(config, year).catch((e) => {
      cache.delete(year);
      throw e;
    });
    cache.set(year, { until: now + 60000, result });
    return result;
  }
  let lastSweep = 0;
  function live(year: number) {
    const file = join(root, "db", "ideations.db");
    const rows = new Map<
      string,
      { id: string; delivered: number | null; status: string; ready: number | null }
    >();
    if (!existsSync(file)) return rows;
    const store = new IdeationStore(root);
    try {
      // The server may have restarted after the message left. Recover from
      // the actual outbound transcript, never from a click or a page view.
      if (Date.now() - lastSweep >= 15000) {
        for (const key of new Set(
          store
            .listUndelivered()
            .filter((p) => p.threadKey.startsWith("wrapped-"))
            .map((p) => p.sessionKey),
        )) {
          if (isSmsSession(key)) {
            if (deps.sms) sweepSmsDeliveries(store, deps.sms, key, chatIdFromKey(key));
          } else
            sweepDeliveries(
              store,
              deps.chatDb,
              key,
              chatGuidsForSession(key, deps.chatDb, deps.contacts),
            );
        }
        lastSweep = Date.now();
      }
      const editions = store.db
        .query<
          {
            id: string;
            session_key: string;
            delivered: number | null;
            status: string;
            ready: number | null;
          },
          [string]
        >(
          "SELECT id,session_key,delivered_ms delivered,status,ready_ms ready FROM ideations WHERE thread_key=? AND (status IN ('building','ready') OR delivered_ms IS NOT NULL) ORDER BY created_ms",
        )
        .all(`wrapped-${year}`);
      for (const row of editions) rows.set(row.session_key, row);
      return rows;
    } finally {
      store.close();
    }
  }

  function workers(limit: number) {
    const pending: Run[] = [];
    let running = 0;
    function pump() {
      while (running < limit && pending.length) {
        const job = pending.shift()!;
        const { dir, args, progress } = job;
        if (!existsSync(dir)) {
          active.delete(dir);
          continue;
        }
        running++;
        progress(
          args[0] === "queue"
            ? "Checking the approved page"
            : args.includes("--resume")
              ? "Checking saved work against this chat"
              : "Reading the year",
        );
        void (deps.run ?? runWorker)(job)
          .then(() => {
            progress(args[0] === "draft" ? "Ready for review" : "Queued for delivery");
            if (args[0] !== "draft") rmSync(dir, { recursive: true, force: true });
          })
          .catch((error) => {
            progress("Stopped · check Needs attention");
            if (existsSync(dir))
              writeFileSync(join(dir, "failure.txt"), String(error.message).slice(0, 320), {
                mode: 0o600,
              });
          })
          .finally(() => {
            active.delete(dir);
            running--;
            pump();
          });
      }
    }
    return (job: Run) => {
      pending.push(job);
      pump();
    };
  }
  const enqueue = workers(2);
  // A reviewed page only needs a short browser check. Keep immediate offers
  // available while both research workers are studying other conversations.
  const enqueueNow = workers(1);

  function overview(year: number, candidates: Candidates): WrappedOverview {
    const published = live(year);
    // A contact who switches between iMessage and SMS still has one edition.
    const recipient = (key: string) =>
      isGroupSession(key) ? key : deps.contacts.canon(chatIdFromKey(key));
    const saved = new Set([...published.keys()].map(recipient));
    const audience = candidates.filter((p) => published.has(p.key) || !saved.has(recipient(p.key)));
    for (const key of published.keys())
      if (!audience.some((a) => a.key === key))
        audience.push({
          key,
          recent: 0,
          yearDays: 0,
          months: 0,
          otherReason: undefined,
          insufficient: undefined,
          proactive: false,
          snoozeUntilMs: null,
        });
    const rows = audience.map(
      ({
        key,
        recent,
        yearDays,
        months,
        otherReason,
        insufficient,
        proactive,
        snoozeUntilMs,
      }): WrappedRow => {
        const id = basename(base(key));
        const dir = join(base(key), String(year));
        const row: WrappedRow = {
          id,
          label: deps.label(key),
          group: isGroupSession(key),
          channel: isSmsSession(key) ? "SMS" : "iMessage",
          days: recent,
          yearDays,
          months,
          otherReason,
          proactive,
          snoozeUntilMs: snoozeUntilMs && snoozeUntilMs > Date.now() ? snoozeUntilMs : null,
          deliveredMs: null,
          state: insufficient ? "insufficient" : "available",
          detail: insufficient ?? (otherReason ? "By selection" : "Recommended"),
        };
        const running = active.get(dir);
        if (running) return { ...row, ...running };
        const page = published.get(key);
        if (page)
          return {
            ...row,
            withdrawn: page.status === "withdrawn",
            deliveredMs: page.delivered,
            state: page.delivered ? "delivered" : "waiting",
            detail:
              page.status === "withdrawn"
                ? "Sent · link removed"
                : page.delivered
                  ? `Sent ${new Date(page.delivered).toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}`
                  : page.status === "building"
                    ? "Publication pending"
                    : page.ready && Date.now() - page.ready >= HOLD_MS
                      ? "Offer expired · not sent"
                      : "Waiting for delivery",
          };
        const failure = existsSync(join(dir, "failure.txt"))
          ? readFileSync(join(dir, "failure.txt"), "utf8")
          : undefined;
        try {
          if (existsSync(join(dir, "review.json"))) {
            const proof = JSON.parse(readFileSync(join(dir, "review.json"), "utf8"));
            const story = Story.parse(JSON.parse(readFileSync(join(dir, "story.json"), "utf8")));
            if (proof.editor === "model")
              return {
                ...row,
                state: "review",
                detail: "Ready for review",
                review: {
                  failure,
                  invitation: story.invitation,
                  card: linkText(story, year, row.group),
                  versions: proof.versions,
                  months: proof.months,
                  research: proof.research,
                },
              };
          }
        } catch {
          return { ...row, state: "failed", detail: "Incomplete preview. Start a fresh run." };
        }
        if (existsSync(dir))
          return {
            ...row,
            state: "failed",
            resumable: !!savedStudy(dir),
            detail: failure ?? "Interrupted before the draft was ready.",
          };
        return row;
      },
    );
    return {
      year,
      window: config.announcements.window_days,
      minimum: config.announcements.min_active_days,
      tenure: config.announcements.min_tenure_days,
      rows,
    };
  }
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  const currentYear = () => Number(easternDate().slice(0, 4));
  const edition = (value: string) =>
    /^\d{4}$/.test(value) && Number(value) >= 2001 && Number(value) <= currentYear()
      ? Number(value)
      : null;
  app.get("/", async (c) => {
    const year = edition(c.req.query("year") ?? String(currentYear()));
    return year
      ? c.json(overview(year, await people(year)))
      : c.json({ error: "Invalid year." }, 400);
  });
  const find = (id: string, candidates: Candidates) =>
    candidates.find((p) => basename(base(p.key)) === id);
  app.get("/:year/:id/:theme/card.jpg", async (c) => {
    const { year, id, theme } = c.req.param();
    if (!edition(year) || !Object.hasOwn(themes, theme)) return c.notFound();
    const key = find(id, await people(Number(year)))?.key;
    if (!key) return c.notFound();
    const dir = join(base(key), year);
    const path = join(dir, `${theme}.jpg`);
    if (active.has(dir) || !existsSync(join(dir, "review.json")) || !existsSync(path))
      return c.notFound();
    return new Response(Bun.file(path), { headers: ideationHeaders("image/jpeg") });
  });
  app.get("/:year/:id/:theme", async (c) => {
    const { year, id, theme } = c.req.param();
    if (!edition(year) || !Object.hasOwn(themes, theme)) return c.notFound();
    const key = find(id, await people(Number(year)))?.key;
    if (!key) return c.notFound();
    const dir = join(base(key), year);
    if (
      active.has(dir) ||
      !existsSync(join(dir, "review.json")) ||
      !existsSync(join(dir, `${theme}.html`))
    )
      return c.notFound();
    return new Response(readFileSync(join(dir, `${theme}.html`), "utf8"), {
      headers: ideationHeaders("text/html; charset=utf-8"),
    });
  });
  app.post("/:year/:id", async (c) => {
    const input = Body.safeParse(await c.req.json().catch(() => null));
    const year = edition(c.req.param("year"));
    const id = c.req.param("id");
    if (!input.success || !year) return c.json({ error: "Check the year and action." }, 400);
    const body = input.data;
    const candidates = await people(year);
    const candidate = find(id, candidates);
    const key =
      candidate?.key ??
      (body.action === "withdraw"
        ? [...live(year).keys()].find((k) => basename(base(k)) === id)
        : undefined);
    if (!key) return c.json({ error: "This chat is unavailable." }, 404);
    const dir = join(base(key), String(year));
    if (active.has(dir)) return c.json({ error: "This run is busy." }, 409);
    const published = live(year);
    const page = published.get(key);
    if (
      !page &&
      !isGroupSession(key) &&
      [...published.keys()].some(
        (k) =>
          !isGroupSession(k) &&
          deps.contacts.canon(chatIdFromKey(k)) === deps.contacts.canon(chatIdFromKey(key)),
      )
    )
      return c.json({ error: "This person already has an edition on another line." }, 409);
    if (body.action === "withdraw") {
      if (!page) return c.json({ error: "No live page." }, 409);
      const store = new IdeationStore(root);
      try {
        if (!store.withdraw(page.id, "Removed by the operator"))
          return c.json({ error: "Already withdrawn." }, 409);
      } finally {
        store.close();
      }
      rmSync(dir, { recursive: true, force: true });
      return c.json({ ok: true });
    }
    if (page) return c.json({ error: "This edition is already published." }, 409);
    if (body.action === "discard") {
      rmSync(dir, { recursive: true, force: true });
      return c.json({ ok: true });
    }

    if (!candidate || candidate.insufficient)
      return c.json({ error: candidate?.insufficient ?? "This chat is unavailable." }, 409);
    if (body.action === "auto" || body.action === "approve") {
      const proactive = body.when !== "reply";
      if (proactive && (!candidate.proactive || !config.brown_nose.enabled))
        return c.json({ error: "This chat can only receive a link in a reply." }, 409);
      // The roster caches activity for a minute. Check current contact preferences
      // before starting a delivery, then recheck at publication and handoff.
      try {
        editionAudience(root, key, deps.chatDb, proactive ? "direct" : "reply");
      } catch (error) {
        cache.delete(year);
        return c.json(
          {
            error:
              error instanceof DeliveryPaused
                ? error.message
                : "Delivery is unavailable for this chat.",
          },
          409,
        );
      }
    }
    let args: string[];
    if (body.action === "draft" || body.action === "auto") {
      if (candidate.otherReason && !body.includeOther)
        return c.json({ error: "Select this chat individually under More chats." }, 409);
      if (
        existsSync(join(dir, "review.json")) &&
        overview(year, candidates).rows.find((r) => r.id === id)?.state === "review"
      )
        return c.json({ error: "Review or discard the current draft first." }, 409);
      const resume = !!savedStudy(dir);
      if (body.resume && !resume)
        return c.json(
          { error: "Saved study unavailable. Refresh Wrapped to check this draft." },
          409,
        );
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Preserve private instructions on individual and batch retries. Only
      // an explicit replacement changes the brief passed to the director.
      for (const name of readdirSync(dir))
        if (name !== ".workflow" && name !== "direction.txt")
          rmSync(join(dir, name), { recursive: true, force: true });
      if (body.direction?.trim())
        writeFileSync(join(dir, "direction.txt"), body.direction, { mode: 0o600 });
      args =
        body.action === "draft" ? ["draft"] : ["auto", "--theme", body.theme, "--when", body.when];
      if (resume) args.push("--resume");
    } else {
      const row = overview(year, candidates).rows.find((r) => r.id === id);
      if (row?.review?.versions[body.theme] !== body.version)
        return c.json({ error: "Review the current draft first." }, 409);
      args = ["queue", "--theme", body.theme, "--when", body.when, "--approve", body.version];
    }
    if (candidate.otherReason) args.push("--include-other");
    const progress = (detail: string) => {
      const match = detail.match(
        /^(\d+)\/(\d+) · ([a-z]+) · directed by this chat’s Edmund · (.+)$/i,
      );
      const progress = match
        ? {
            current: Number(match[1]),
            total: Number(match[2]),
            phase: match[3]!,
            director: match[4]!,
          }
        : active.get(dir)?.progress;
      const hit = detail.startsWith("Resumed · ");
      const reused = (active.get(dir)?.reused ?? 0) + Number(hit);
      active.set(dir, {
        state: body.action !== "approve" ? "building" : "publishing",
        progress,
        reused,
        detail: hit ? "Checking saved work" : match ? "Edmund is working on this edition" : detail,
      });
      // Share only the stage and a short reference. Editorial feedback can
      // contain quotes and belongs in the private review, never in logs.
      deps.onStage?.(`${year}/${id.slice(0, 8)} ${detail}`);
    };
    progress("In queue");
    const submit = body.action === "approve" && body.when === "now" ? enqueueNow : enqueue;
    submit({ key, year, dir, args, progress });
    return c.json({ ok: true }, 202);
  });
  return app;
}
