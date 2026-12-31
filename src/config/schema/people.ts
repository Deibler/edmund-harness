import { z } from "zod";
import { AudiencesSchema, PromptSectionsSchema } from "../audiences.ts";

const ContactSchema = z.object({
  name: z.string().optional(),
  handles: z.array(z.string()).min(1),
});

/** Who Edmund is, who the people are, and what each of them may do. */
export const people = {
  /** The human operator who runs this assistant. The system prompt tells the
   *  assistant who that is via the `{{owner}}` token, and tells it not to give
   *  the name out when it explains itself; empty ⇒ the prompt falls back to
   *  the generic "your operator". */
  owner: z
    .object({
      name: z.string().default(""),
    })
    .prefault({}),
  self: z.object({
    handles: z.array(z.string()).default([]),
  }),
  identity: z.object({
    names: z.array(z.string()).default(["claude"]),
  }),
  contacts: z.array(ContactSchema).default([]),
  /** Lists of people, named once, for the settings that say who may
   *  (src/config/audiences.ts). */
  audiences: AudiencesSchema,
  /** Parts of the system prompt kept to an audience: a file in persona/ each,
   *  and who gets it (src/model/prompt-sections.ts). */
  prompt_sections: PromptSectionsSchema,
  allowlist: z.object({
    dm: z.array(z.string()).default([]),
    groups: z.array(z.string()).default([]),
    /**
     * Handles that may not write to the assistant or use the website, whatever
     * else would let them in: `dm`, an open allowlist, a guest key.
     */
    blocked: z.array(z.string()).default([]),
  }),
  /**
   * Trust decisions, in one place. The defaults are the safe choice for a new
   * install. A deployment that wants the model to have the run of the host,
   * or wants every allowlisted contact treated as the operator, says so here
   * explicitly so the choice is visible in the config rather than implied by
   * an empty list.
   */
  security: z
    .object({
      /**
       * "sandboxed": Claude Code's built-in host tools (Bash, Read, Write,
       * Edit, Glob, Grep, NotebookEdit, WebFetch) are disallowed for every
       * session, the way they already are for guests; Codex keeps its own
       * sandbox and approval policy; model-authored scripts (data-trigger
       * predicates, refresh scripts) are not executed. The MCP tool surface
       * is unaffected. "full": Claude runs with bypassPermissions and Codex
       * with its sandbox and approvals disabled. The model can do anything
       * the user account running the daemon can.
       */
      model_host_access: z.enum(["sandboxed", "full"]).default("sandboxed"),
      /**
       * What an allowlisted handle that is not an operator gets. "contact":
       * this conversation only. No cross-chat messaging or errands, no
       * contact enumeration, no global or per-person recall scope, no global
       * self-memory writes, no skill publishing or marketplace installs.
       * "operator": every tool, as before this section existed. Groups are
       * always the contact tier under "contact", because the sender of a
       * group message is not known inside tool processes.
       */
      contact_tier: z.enum(["contact", "operator"]).default("contact"),
      /**
       * Handles that are the operator regardless of contact_tier. Empty
       * falls back to [alerts].operator_handle. Compared after handle
       * normalisation.
       */
      operator_handles: z.array(z.string()).default([]),
      /**
       * With [allowlist].dm empty, admit every DM sender. false means an
       * empty list admits nobody (guest access, if enabled, still applies).
       */
      open_dm_allowlist: z.boolean().default(false),
      /**
       * With [allowlist].groups empty, answer in any group that mentions the
       * assistant. false means an empty list registers no groups.
       */
      open_group_allowlist: z.boolean().default(false),
    })
    .default({
      model_host_access: "sandboxed",
      contact_tier: "contact",
      operator_handles: [],
      open_dm_allowlist: false,
      open_group_allowlist: false,
    }),
  /**
   * Keyed guest access — lets an unknown DM sender through the gate when they
   * present an active campaign key, and admits handles vouched by
   * co-membership in a registered group. Guests get the full persona on a
   * conversation-scoped session with a reduced tool surface; see
   * docs/design/guest-access-plan.md. `enabled = false` (the default) is the
   * exact pre-guest gate behavior.
   */
  guest_access: z
    .object({
      enabled: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * One campaign per audience: an access key, a context markdown file
   * appended to keyed guests' system prompts, and per-campaign limits.
   * Key matching is case-insensitive everywhere (activation scan, dedupe).
   */
  guest_campaigns: z
    .array(
      z.object({
        /** The access key a sender must include in a DM. >= 8 chars so a
         *  casual word can't collide with it in normal conversation. */
        key: z.string().min(8, "guest campaign keys must be >= 8 chars"),
        /** Human label — used in operator alerts ("<label> key activated"). */
        label: z.string().min(1),
        /** Markdown file (repo-relative) appended to guest system prompts. */
        context: z.string().min(1),
        /** Optional ISO date. Past it the key is inert AND replies stop. */
        expires: z
          .string()
          .refine((s) => !Number.isNaN(Date.parse(s)), "expires must be an ISO date")
          .optional(),
        /** Lifetime USD ceiling for the campaign, via the spend ledger. */
        max_spend_usd: z.number().positive().optional(),
        /** Per-campaign daily message ceiling. */
        max_messages_per_day: z.number().int().positive().optional(),
        /** What this campaign's keyed guests can use. "guest": the reduced
         *  guest surface. "allowlisted": the loadout an allowlisted DM gets
         *  ([security] contact_tier and model_host_access); caps, expiry and
         *  the campaign context still apply. */
        loadout: z.enum(["guest", "allowlisted"]).default("guest"),
      }),
    )
    .superRefine((campaigns, ctx) => {
      const seen = new Set<string>();
      for (const c of campaigns) {
        const norm = c.key.trim().toLowerCase();
        if (seen.has(norm)) {
          ctx.addIssue({ code: "custom", message: `duplicate guest campaign key "${c.key}"` });
        }
        seen.add(norm);
      }
    })
    .default([]),
};

export type Contact = z.infer<typeof ContactSchema>;
