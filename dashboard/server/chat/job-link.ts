import type { Context } from "hono";
import { Hono } from "hono";
import { type JobLink, JobLinks, jobLinkPath } from "../../../src/agents/job-links.ts";
import { JobStore } from "../../../src/agents/job-store.ts";
import { isGroupSession } from "../../../src/sessions/key.ts";
import { pageWithPreview } from "../link-preview.ts";
import type { ChatDeps, ChatEnv } from "./deps.ts";

/**
 * A link to a job, as whoever holds it sees it: the site's own page, whose
 * preview has the job's title and picture. Nothing else of the job is here;
 * the page asks for that once somebody has signed in (jobs.ts), or with the key
 * in a group's link (group-routes.ts).
 *
 * A job that is not there, or whose person may not use the site just now, looks
 * like the site itself, so the address says nothing of whether it ever was one.
 */
export function jobLinkRoutes(
  deps: ChatDeps,
  /** Answers with a page, as the site's other pages are. */
  answer: (c: Context<ChatEnv>, html: string | null) => Response,
): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();
  const links = new JobLinks(new JobStore(deps.agents));
  const shown = (id: string): JobLink | null => {
    const link = links.of(id);
    if (!link) return null;
    const refuses = isGroupSession(link.sessionKey) ? deps.refusesGroup : deps.refuses;
    return refuses(link.sessionKey) === null ? link : null;
  };
  const { distDir, origin } = deps;

  app.get("/job/:id", async (c) => {
    const id = c.req.param("id");
    const link = shown(id);
    if (!link) return answer(c, await pageWithPreview({ distDir, page: "site", origin }));
    const path = jobLinkPath(id);
    const job = {
      title: link.title,
      about: link.about,
      ...(links.picture(id) ? { picture: `${path}/card.jpg`, shows: link.title } : {}),
    };
    // One of a group opens in the page anyone in it can look at.
    const page = isGroupSession(link.sessionKey) ? "group" : "site";
    return answer(c, await pageWithPreview({ distDir, page, origin, path, job }));
  });

  app.get("/job/:id/card.jpg", (c) => {
    const id = c.req.param("id");
    const picture = shown(id) && links.picture(id);
    if (!picture) return c.text("not found", 404);
    return new Response(new Uint8Array(picture), {
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=86400",
        // Shown by whatever the link was sent in.
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    });
  });

  return app;
}
