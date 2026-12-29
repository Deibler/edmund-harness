import { z } from "zod";
import { drawJobCard } from "../../agents/job-card.ts";
import { JobLinks, jobLinkPath } from "../../agents/job-links.ts";
import type { JobStore } from "../../agents/job-store.ts";
import type { Job } from "../../agents/job-types.ts";
import { starterOf } from "../../agents/trigger-text.ts";
import { loadPortalSecret } from "../../portal/token.ts";
import { isWithin, taskOf, threadOf } from "../../sessions/key.ts";
import { StateStore } from "../../sessions/store.ts";
import { accessFor } from "../../webchat/access.ts";
import { mayUseWebsite, siteOrigin } from "../../webchat/admission.ts";
import { WebChatStore } from "../../webchat/store.ts";
import type { JobPicture } from "../../webchat/wire.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

/**
 * The link to follow a job by. Edmund says a job is worth following; whether a
 * link comes of it is decided here, from what is on record, because one that
 * comes too often is one nobody opens.
 */

/** A job is worth a link from this many minutes, or this many helpers. */
const LONG_MINUTES = 15;
const MANY_HELPERS = 3;
/** The reply does not wait longer than this for the picture. */
const PICTURE_MS = 4_000;

/** An address, an email address or a phone number: never on something anyone can open. */
const PRIVATE = /\S@\S|https?:|www\.|(?:\d[\s().-]*){9,}/i;
const forAnyone = (most: number) =>
  z
    .string()
    .trim()
    .min(3)
    .max(most)
    .refine((s) => !PRIVATE.test(s), "no phone numbers, email addresses or links on the card");

export const Follow = z
  .object({
    minutes: z.number().int().min(1).max(600).describe("How long you expect the job to take."),
    card_title: forAnyone(48).describe(
      "The title on the link's picture, in two to six plain words. Anyone who sees the link can read it, so no names or addresses. If the job is private (health, money, family, a surprise), something that gives nothing away: 'Research for you'.",
    ),
    card_line: forAnyone(120).describe(
      "The line under it: what they will have at the end, not how it is going. As careful as the title.",
    ),
  })
  .optional()
  .describe(
    "Set for a job the person may want to watch: 15 minutes or more, or a big one with several helpers, that they asked for. You may be given a link, to put in the text where you say you are starting.",
  );
export type FollowArgs = NonNullable<z.infer<typeof Follow>>;

/** Whether this conversation can have links at all. */
export const canFollow = (ctx: ToolContext): boolean =>
  siteOrigin(ctx.config) !== null && mayUseWebsite(ctx.config, ctx.sessionKey);

type Draw = typeof drawJobCard;

export function jobLinks(ctx: ToolContext, jobs: () => JobStore, draw: Draw = drawJobCard) {
  const links = () => new JobLinks(jobs());

  const address = (job: Job) => `${siteOrigin(ctx.config)}${jobLinkPath(job.id)}`;

  /** The link, with its picture ready where that is quick. */
  async function give(job: Job, words: { title: string; about: string }): Promise<string> {
    if (links().give(job, words)) {
      const picture = draw(pictureOf(jobs(), job, words.title)).then(
        (jpeg) => jpeg && links().setPicture(job.id, jpeg),
      );
      await Promise.race([picture, Bun.sleep(PICTURE_MS)]);
    }
    return address(job);
  }

  /** What start_job adds about a link. */
  async function forNew(job: Job, follow: FollowArgs): Promise<string> {
    const why = whyNone(ctx, jobs(), job, follow.minutes);
    if (why) return `No link this time: ${why}. Say nothing about one.`;
    const link = await give(job, { title: follow.card_title, about: follow.card_line });
    return [
      `They can follow it here: ${link}`,
      "Put that at the end of the text where you say you are starting, once, and never as a text of its own. Do not send it again. When the job is done, text them what came of it, not the link.",
      ...(isSignedIn(ctx)
        ? []
        : [
            "They are not signed in to your website anywhere, so it will ask them for a code: say you can text one (send_chat_link).",
          ]),
    ].join("\n");
  }

  const tool: ToolDef = {
    name: "job_links",
    description:
      "Links to follow a job on your website. start_job gives you one when it is worth it. Use this when they ask to see or follow a job, or say they do not want such links.",
    inputSchema: z.object({
      wanted: z
        .boolean()
        .describe(
          "true: they asked for one. false: they do not want them, and none come until they ask again.",
        ),
      job: z.string().optional().describe("With wanted: the job they want the link of, by its id."),
      card_title: forAnyone(48)
        .optional()
        .describe("With job: the title on the link's picture, as for start_job."),
    }),
    handler: async (args: { wanted: boolean; job?: string; card_title?: string }) => {
      const say = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text }],
        isError,
      });
      const job = args.job ? jobs().get(args.job) : null;
      if (args.job && (!job || !isWithin(job.sessionKey, threadOf(ctx)))) {
        return say(
          `no job ${args.job} in this conversation. read_job() lists the ones there are.`,
          true,
        );
      }
      if (job && args.wanted && !links().of(job.id) && !args.card_title) {
        return say("this job has no link yet: give its `card_title` too", true);
      }
      links().wants(ctx.sessionKey, args.wanted);
      if (!args.wanted) return say("No more links to jobs, until they ask for one.");
      if (!job) return say("Noted. The next job worth following comes with a link.");
      const link = await give(job, {
        title: args.card_title ?? "",
        about: "What Edmund is working on for you.",
      });
      return say(`${link}\nPut it in your reply.`);
    },
  };

  return { forNew, tool };
}

/** Why a job gets no link, or null. What Edmund expects of it is his word; the rest is on record. */
function whyNone(ctx: ToolContext, jobs: JobStore, job: Job, minutes: number): string | null {
  if (!canFollow(ctx)) return "this conversation has no website";
  const team = jobs.agents.listTeam(job.id);
  if (minutes < LONG_MINUTES && team.length < MANY_HELPERS) return "it will be over soon";
  const state = new StateStore(ctx.dataDir);
  try {
    if (!state.turnSender(ctx.sessionKey)) return "nobody's message started this turn";
  } finally {
    state.close();
  }
  if (isOnTheSite(ctx)) return "they are on your website, where the job shows by itself";
  return new JobLinks(jobs).whyNot(ctx.sessionKey);
}

/** This turn answers the website, or one of their tasks there. */
function isOnTheSite(ctx: ToolContext): boolean {
  const thread = threadOf(ctx);
  if (taskOf(thread)) return true;
  const store = new WebChatStore(ctx.dataDir);
  try {
    return store.openTurnFor(thread) !== null;
  } finally {
    store.close();
  }
}

function isSignedIn(ctx: ToolContext): boolean {
  const access = accessFor(ctx.config.webchat, ctx.dataDir, loadPortalSecret(ctx.dataDir));
  try {
    return access.devices(ctx.sessionKey).length > 0;
  } finally {
    access.close();
  }
}

/** The title for the card, and the team as Edmund set it up. Nobody's name is on it. */
function pictureOf(jobs: JobStore, job: Job, title: string): JobPicture {
  const triggers = jobs.triggers(job.id);
  const team = jobs.agents.listTeam(job.id).sort((a, b) => a.spawnedAt - b.spawnedAt);
  const place = new Map(team.map((a, i) => [a.id, String(i)]));
  return {
    title,
    team: team.map((a) => {
      const starter = starterOf(triggers, a);
      return {
        id: place.get(a.id)!,
        letter: a.copy ? null : (a.name ?? "").charAt(0).toUpperCase(),
        startsWhen: starter?.when ?? null,
        startsAfter: (starter?.who && place.get(starter.who)) || null,
      };
    }),
  };
}
