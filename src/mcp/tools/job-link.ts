import { z } from "zod";
import { drawJobCard } from "../../agents/job-card.ts";
import { JobLinks, jobLinkPath } from "../../agents/job-links.ts";
import type { JobStore } from "../../agents/job-store.ts";
import type { Job } from "../../agents/job-types.ts";
import { starterOf } from "../../agents/trigger-text.ts";
import { loadPortalSecret } from "../../portal/token.ts";
import { isGroupSession, isWithin, taskOf, threadOf } from "../../sessions/key.ts";
import { StateStore } from "../../sessions/store.ts";
import { GROUP_LINK_DAYS, accessFor } from "../../webchat/access.ts";
import { mayShowGroup, mayUseWebsite, siteOrigin } from "../../webchat/admission.ts";
import { GROUP_PATH } from "../../webchat/signed-links.ts";
import { WebChatStore } from "../../webchat/store.ts";
import type { JobPicture } from "../../webchat/wire.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

/**
 * The link to follow a job by. A job somebody is there for comes with one, and
 * whether they are is decided here, from what is on record. Edmund is not asked:
 * while he had to mark a job as worth following, he marked 3 of the 9 that
 * people had asked him for, and they had to ask for the rest (2026-12-30).
 *
 * What opens it is added when the text goes out (webchat/signed-links.ts). In a
 * group it opens a page of what he is doing for the group, for everybody in it.
 */

/** Somebody who wrote this recently is there, though it was not a message that started the turn. */
const THERE_MS = 60 * 60_000;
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
    card_title: forAnyone(48).describe(
      "The title on the link's picture, in two to six plain words. Anyone who sees the link can read it, so no names or addresses. If the job is private (health, money, family, a surprise), something that gives nothing away: 'Research for you'.",
    ),
    card_line: forAnyone(120).describe(
      "The line under it: what they will have at the end, not how it is going. As careful as the title.",
    ),
  })
  .optional()
  .describe(
    "What the link to a new job says of it. Set it on every new job: the person is given a link to watch it by, for the text where you say you are starting.",
  );
export type FollowArgs = NonNullable<z.infer<typeof Follow>>;

/** For a job he gave no words for. Its own title was not written for anyone to read. */
const PLAIN: FollowArgs = {
  card_title: "Edmund is on it",
  card_line: "See what he is doing for you, step by step.",
};

/** Whether this conversation can have links at all. */
export const canFollow = (ctx: ToolContext): boolean =>
  siteOrigin(ctx.config) !== null &&
  (isGroupSession(ctx.sessionKey) ? mayShowGroup : mayUseWebsite)(ctx.config, ctx.sessionKey);

/** Said wherever he is handed one, or he sends a sign-in link beside it. */
const opensBy = (sessionKey: string): string =>
  isGroupSession(sessionKey)
    ? `It opens for anyone in the group, with nothing to type, for ${GROUP_LINK_DAYS} days. It shows this group's tasks, who is on each and what kind of step they are at. Nothing can be asked or stopped there: that is said here.`
    : "It signs them in by itself, and a code for a browser that asks is added under it as it goes out, so send no other link or code.";

type Draw = typeof drawJobCard;

export function jobLinks(ctx: ToolContext, jobs: () => JobStore, draw: Draw = drawJobCard) {
  const links = () => new JobLinks(jobs());
  const opens = opensBy(ctx.sessionKey);
  const inGroup = isGroupSession(ctx.sessionKey);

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
  async function forNew(job: Job, words: FollowArgs = PLAIN): Promise<string> {
    const why = whyNone(ctx, jobs());
    if (why) return `No link this time: ${why}. Say nothing about one.`;
    const link = await give(job, { title: words.card_title, about: words.card_line });
    return [
      `They can follow it here: ${link}`,
      `Put that at the end of the text where you say you are starting, once, and never as a text of its own. ${opens} Do not send it again. When the job is done, text them what came of it, not the link.`,
    ].join("\n");
  }

  const tool: ToolDef = {
    name: "job_links",
    description:
      "Links to follow a job on your website. start_job gives you one for each job they are there for. Use this when they ask to see or follow a job, or say they do not want such links.",
    inputSchema: z.object({
      wanted: z
        .boolean()
        .describe(
          "true: they asked for one. false: they do not want them, and none come until they ask again. In a group that also ends the ones it has.",
        ),
      job: z
        .string()
        .optional()
        .describe(
          "With wanted: the job they want the link of, by its id. In a group, leave it out for the page with all of the group's tasks.",
        ),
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
      if (!args.wanted) {
        const none = "No more links to jobs, until they ask for one.";
        if (!inGroup) return say(none);
        endGroupLinks(ctx);
        return say(`${none} The ones this group has no longer open.`);
      }
      if (!job && inGroup) {
        const all = `${siteOrigin(ctx.config)}${GROUP_PATH}`;
        return say(
          `${all}\nEverything you are doing for this group. Put it in your reply. ${opens}`,
        );
      }
      if (!job) return say("Noted. The next job comes with a link.");
      const link = await give(job, {
        title: args.card_title ?? "",
        about: `What Edmund is working on for ${inGroup ? "the group" : "you"}.`,
      });
      return say(`${link}\nPut it in your reply. ${opens}`);
    },
  };

  return { forNew, tool };
}

/** Every link to the group's page stops opening it. */
function endGroupLinks({ config, dataDir, sessionKey }: ToolContext): void {
  const access = accessFor(config.webchat, dataDir, loadPortalSecret(dataDir));
  try {
    access.signOut(sessionKey);
  } finally {
    access.close();
  }
}

/** Why a job gets no link, or null. All of it is on record. */
function whyNone(ctx: ToolContext, jobs: JobStore): string | null {
  if (!canFollow(ctx)) return "this conversation has no website";
  if (!isThere(ctx)) return "they are not waiting for it just now";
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

/** They started this turn, or wrote not long ago: a job he begins on news of the last one is still theirs. */
function isThere(ctx: ToolContext): boolean {
  const state = new StateStore(ctx.dataDir);
  try {
    if (state.turnSender(ctx.sessionKey)) return true;
    const wrote = state.getSession(threadOf(ctx))?.lastInboundMs ?? 0;
    return Date.now() - wrote < THERE_MS;
  } finally {
    state.close();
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
