import { Hono } from "hono";
import { getChatDisplayName } from "../../../src/imessage/participants.ts";
import { chatIdFromKey } from "../../../src/sessions/key.ts";
import { MISSING } from "./answers.ts";
import type { GroupEnv } from "./deps.ts";
import { callerOf, limit, numberIn, withGroupKey } from "./guard.ts";
import type { ChatParts } from "./parts.ts";
import { tagOf } from "./tag.ts";
import type { AgentPage, GroupPage, GroupRead } from "./types.ts";

/**
 * What the page of a group reads: what Edmund is doing for it, and no more.
 *
 * Whoever has the link may look, so nothing here changes anything, and nothing
 * said in the group is here either. It is the only place a group's key is
 * taken. What of a job is shown is what everyone but the operator sees of
 * their own (jobs.ts, work.ts): who is on it, how each of them stands and what
 * kind of step it is at. What the helpers write may hold what Edmund knows
 * from elsewhere.
 */
export function groupRoutes({ deps, jobs, work }: ChatParts): Hono<GroupEnv> {
  const app = new Hono<GroupEnv>();
  // Several people look from one home, each asking every few seconds.
  app.use("*", limit<GroupEnv>(3_000, 60_000, callerOf), withGroupKey(deps));

  app.get("/work", (c) => {
    const group = c.get("group");
    const page: GroupPage = {
      name: getChatDisplayName(deps.chatDb, chatIdFromKey(group)) || null,
      work: work.list(group),
      doing: work.doing(group),
    };
    const tag = tagOf(page);
    return c.json({ tag, page: tag === c.req.query("seen") ? null : page } satisfies GroupRead);
  });

  app.get("/jobs/:id", (c) => {
    const read = jobs.read(c.get("group"), c.req.param("id"), c.req.query("seen"));
    return read ? c.json(read) : c.json(MISSING, 404);
  });

  app.get("/agents/:id", (c) => {
    const agent = work.agentPage(c.get("group"), c.req.param("id"));
    return agent ? c.json({ ...agent, messages: [] } satisfies AgentPage) : c.json(MISSING, 404);
  });

  app.get("/agents/:id/record", (c) => {
    const after = numberIn(c.req.query("after")) ?? 0;
    const record = work.record(c.get("group"), c.req.param("id"), after);
    return record ? c.json(record) : c.json(MISSING, 404);
  });

  // Nothing else, and nothing falls through to what a signed-in browser may ask.
  app.all("*", (c) => c.json(MISSING, 404));
  return app;
}
