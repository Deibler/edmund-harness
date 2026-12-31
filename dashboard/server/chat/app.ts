import { type Context, Hono } from "hono";
import { ClosedStore } from "../../../src/webchat/closed.ts";
import { PlainStore } from "../../../src/webchat/plain/store.ts";
import { TaskStore } from "../../../src/webchat/tasks.ts";
import { pageWithPreview } from "../link-preview.ts";
import { errorHandler } from "../middleware/error.ts";
import { portalStaticRoutes } from "../routes/portalStatic.ts";
import { Attachments } from "./attachments.ts";
import { conversationRoutes } from "./conversation-routes.ts";
import type { ChatDeps, ChatEnv } from "./deps.ts";
import { fileRoutes } from "./file-routes.ts";
import { groupRoutes } from "./group-routes.ts";
import {
  deviceOf,
  limit,
  ownAddressOnly,
  pageHeaders,
  sameOriginOnly,
  signedInOnly,
  smallBody,
} from "./guard.ts";
import { jobLinkRoutes } from "./job-link.ts";
import { jobRoutes } from "./job-routes.ts";
import { Jobs } from "./jobs.ts";
import { ownRoutes } from "./own-routes.ts";
import type { ChatParts } from "./parts.ts";
import { Previews } from "./previews.ts";
import { sideRoutes } from "./side-routes.ts";
import { signInRoutes } from "./signin.ts";
import { taskRoutes } from "./task-routes.ts";
import { Timeline } from "./timeline.ts";
import { Work } from "./work.ts";

/**
 * What the page opens with, asked for beside its scripts and not after them. Only
 * by a browser that will be answered: the refusal of one that is not signed in was
 * kept, and given to the page as the answer once it had signed in (2026-12-23).
 */
const AHEAD = "</api/start>; rel=preload; as=fetch; crossorigin";

/**
 * What makes a link's preview may read the page and its picture. Every answer
 * says it is not to be listed, which a search engine only learns by reading it.
 */
const ROBOTS =
  "User-agent: *\nAllow: /$\nAllow: /open$\nAllow: /group$\nAllow: /job/\nAllow: /brand/\nDisallow: /\n";

/**
 * The website people talk to Edmund on.
 *
 * Everything under /api but signing in needs a signed-in browser, and so does
 * every file. Each answer is about that browser's own conversation: no route
 * takes a session from the request. A group's page stands apart: the key of
 * its link opens what is under /api/group, and nothing else takes one.
 *
 * Files have an address of their own, not one under /api: a page of them is
 * thirty pictures at once, which is what a rule in front of the site that
 * counts calls to /api takes for an attack (Cloudflare, 2026-12-23).
 */
export function chatApp(deps: ChatDeps): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();
  app.onError(errorHandler);
  app.use("*", pageHeaders());
  app.use("*", ownAddressOnly(deps.origin));

  // Hono answers a HEAD by running the GET, and the body it drops is never
  // told to stop: twelve of them held every live line a browser may have.
  app.use("/api/*", (c, next) =>
    c.req.method === "HEAD" ? Promise.resolve(c.body(null, 405)) : next(),
  );
  app.use("/api/*", sameOriginOnly(deps.origin));
  app.use("/files/*", sameOriginOnly(deps.origin));

  const attachments = new Attachments(deps);
  const plain = new PlainStore(deps.store.db);
  const work = new Work(deps, plain);
  const parts: ChatParts = {
    deps,
    attachments,
    timeline: new Timeline(deps.chatDb, deps.store, attachments),
    work,
    jobs: new Jobs(deps, plain, work),
    previews: new Previews(deps.dataDir),
    plain,
    closed: new ClosedStore(deps.store.db),
    tasks: new TaskStore(deps.store.db),
  };
  // These two ask for no signed-in browser, so they stand before what does.
  app.route("/api", signInRoutes(deps));
  app.route("/api/group", groupRoutes(parts));

  const perPerson = (max: number) => limit(max, 60_000, (c) => c.get("device").sessionKey);
  const asked = perPerson(1_800);
  for (const path of ["/api/*", "/files/*"]) app.use(path, signedInOnly(deps), asked);
  // Reads a stretch of the conversation for each time the topic came up.
  app.use("/api/topics/*", perPerson(120));
  // An upload has a limit of its own and is never held in memory.
  const small = smallBody(512 * 1024);
  app.use("/api/*", (c, next) => (c.req.path === "/api/uploads" ? next() : small(c, next)));

  app.route("/api", ownRoutes(parts));
  app.route("/api", conversationRoutes(parts));
  app.route("/api", taskRoutes(parts));
  app.route("/files", fileRoutes(parts));
  app.route("/api", jobRoutes(parts));
  app.route("/api", sideRoutes(parts));
  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  app.route("/", portalStaticRoutes({ distDir: deps.distDir, mediaDir: deps.mediaDir }));
  app.get("/robots.txt", (c) => c.text(ROBOTS));
  // `no-transform`: Cloudflare otherwise writes its analytics script into the page.
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
  };
  /** `ahead` of its scripts, where they will be answered. */
  const answer = (c: Context<ChatEnv>, html: string | null, ahead = false) =>
    html
      ? new Response(html, { headers: ahead ? { ...headers, Link: AHEAD } : headers })
      : c.text("The site has not been built: bun run portal:build", 503);
  const { distDir, origin } = deps;
  for (const [path, page] of [
    ["/", "site"],
    ["/open", "invitation"],
    ["/group", "group"],
  ] as const) {
    app.get(path, async (c) => {
      const html = await pageWithPreview({ distDir, page, origin, path });
      return answer(c, html, path === "/" && deviceOf(c, deps) !== null);
    });
  }
  app.route("/", jobLinkRoutes(deps, answer));
  app.notFound((c) => c.text("not found", 404));
  return app;
}
