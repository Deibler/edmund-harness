/**
 * What a caller says to put on the mirror, and the stored content it becomes.
 * The tools, the refresh scripts and the scene script all go through it.
 */
import { z } from "zod";
import { genId } from "../../../src/util/ids.ts";
import {
  MIRROR_INTENTS,
  MirrorComponentSpecSchema,
  type MirrorContent,
  MirrorLifespanSchema,
  MirrorPresentationSchema,
  MirrorZoneSchema,
  placementForIntent,
  placementZone,
} from "./protocol.ts";
import { ASKED_CAP_SECONDS, IN_USE_CAP_SECONDS, inUse, isAsked } from "./states.ts";
import type { MirrorContentInput } from "./store.ts";

export const MirrorLifespanInputSchema = z.preprocess(
  (value) => (typeof value === "string" ? { mode: value } : value),
  z
    .object({
      mode: MirrorLifespanSchema.default("ephemeral"),
      ttl_seconds: z.number().int().min(15).max(86_400).nullable().optional(),
    })
    .default({ mode: "ephemeral" }),
);
const LifespanInput = MirrorLifespanInputSchema;

const ContentBaseInput = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/)
    .optional()
    .describe("Stable ID. Reuse it to replace/update the same content."),
  page: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/)
    .default("home"),
  // Defaulted rather than required-with-a-refine on purpose. A `.refine()`
  // produces a ZodEffects, and an unsupported zod node in this converter
  // does not fail loudly — it publishes an EMPTY tool schema and the model
  // is left guessing the call shape. Not worth it for an invariant a good
  // default expresses anyway: content with no stated intent and no zone is
  // an answer, which is what almost all of it is.
  intent: z
    .enum(MIRROR_INTENTS)
    .optional()
    .describe(
      "Which of the mirror's two states it belongs to. " +
        "'answer' = ASKED: somebody wants it now; it takes the glass and fades back by itself. " +
        "'focus' = ASKED and in use: a recipe mid-cook, a running timer; stays until it is over. " +
        "'ambient' = PASSIVE: nobody asked; it takes quiet turns (weather, a countdown to a day). " +
        "Leave out for the right default: 'answer' when you are replying to someone, 'ambient' on your own schedule, unchanged for an item already up. " +
        "Prefer this over picking a zone.",
    ),
  zone: MirrorZoneSchema.optional().describe(
    "Override the zone the intent would have chosen. Only worth setting when you have a specific reason the device could not know.",
  ),
  presentation: MirrorPresentationSchema.optional(),
  lifespan: LifespanInput.optional(),
  priority: z.number().int().min(-100).max(100).optional(),
});

export const RenderInput = z.intersection(ContentBaseInput, MirrorComponentSpecSchema);
/** Exported for refresh.ts: deterministic refresh scripts must produce a
 *  value that validates EXACTLY like an update_mirror_content call. */
export const UpdateInput = z.intersection(
  ContentBaseInput.extend({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/),
  }),
  MirrorComponentSpecSchema,
);

export function toContentInput(
  args: z.infer<typeof RenderInput> & { id: string },
  defaultTtlSeconds: number,
  turn: { existing?: MirrorContent | null; onMyOwn?: boolean } = {},
): MirrorContentInput {
  // The intent decides all four layout fields; anything stated explicitly
  // wins over what it chose. With no intent, an item that is already up stays
  // where and what it was, so an update never turns the passive weather into an
  // answer that fades away. A new one is an answer, unless nobody asked.
  const kept = args.intent ? null : turn.existing;
  const chosen =
    kept ??
    placementForIntent(args.intent ?? (turn.onMyOwn ? "ambient" : "answer"), args.component);
  const zone = args.zone ?? chosen.zone;
  const presentation = args.presentation ?? chosen.presentation;
  const mode = args.lifespan?.mode ?? chosen.lifespan;
  const priority = args.priority ?? chosen.priority;
  // The screen counts how long an answer stays, from the end of talking. The
  // expiry here is only the safety net, so it is never a short one.
  let ttl: number | null = null;
  if (mode !== "persistent" && isAsked({ id: args.id, presentation, lifespan: mode })) {
    const cap = inUse({ presentation, component: args.component })
      ? IN_USE_CAP_SECONDS
      : Math.max(ASKED_CAP_SECONDS, defaultTtlSeconds);
    ttl = Math.max(cap, args.lifespan?.ttl_seconds ?? 0);
  }

  return {
    id: args.id,
    page: args.page,
    // Legibility outranks intent, and this runs last so it applies either
    // way: an "ambient" list_card is still prose, and prose in a corner
    // column wraps at about seven characters a line. It comes out in a
    // full-width band at ambient priority, which is the sane reading of the
    // request rather than an error to argue with.
    zone: placementZone(zone, args.component),
    presentation,
    component: args.component,
    props: args.props,
    lifespan: mode,
    priority,
    expiresAtMs: ttl == null ? null : Date.now() + ttl * 1_000,
  } as MirrorContentInput;
}

export function safeContentId(component: string): string {
  const suffix = genId("content").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${component}:${suffix}`.slice(0, 80);
}
