import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { runRefreshScriptSource } from "../../../src/refresh/runner.ts";
import { RefreshScriptStore } from "../../../src/refresh/store.ts";
import { hostAccess } from "../../../src/security/policy.ts";
import { applyMirrorRefresh } from "../refresh.ts";
import { isMirrorSession } from "../src/context.ts";
import { type MirrorKit, err, ok } from "./kit.ts";

/** Scripts that keep something on the mirror current. */
export function refreshTools(kit: MirrorKit): ToolDef[] {
  const { ctx } = kit;
  return [
    {
      name: "set_refresh_script",
      description:
        "Author a DETERMINISTIC refresh for a recurring widget update — replaces a model-turn cron for pure fetch→render refreshes (weather, scores, prices). You write an async JS function BODY once (bun runtime, global `fetch` available); the daemon runs it on the given interval for FREE — no model turn — and applies whatever it returns as an update_mirror_content call. The body MUST `return` the complete update args object: {id, page, zone, presentation, lifespan?, priority?, component, props}. It is validated by running once RIGHT NOW (which also refreshes the widget); a broken script never arms. Re-arming the same name replaces the old script. If the script starts failing, you get woken with the error to fix it — until then, zero tokens per refresh. After arming, CANCEL the old refresh cron for this widget if one exists.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(60)
          .describe("Stable name, e.g. 'weather-widget'. Re-use to replace."),
        brief: z
          .string()
          .min(1)
          .describe(
            "What this refresh maintains + data source + shape notes. Context for future-you when repairing it.",
          ),
        script: z
          .string()
          .min(1)
          .describe(
            "Async JS function body. Example: const r = await fetch('https://api.weather.gov/...', {headers:{'User-Agent':'edmund-harness'}}); const d = await r.json(); return {id:'weather', page:'home', zone:'top_right', presentation:'widget', lifespan:{mode:'persistent'}, component:'…', props:{…}};",
          ),
        interval_minutes: z
          .number()
          .int()
          .min(5)
          .max(1440)
          .default(60)
          .describe("Refresh cadence. Match the data's tempo."),
      }),
      handler: async (args) => {
        if (hostAccess(ctx.config) !== "full") {
          return {
            content: [
              {
                type: "text" as const,
                text: 'refresh scripts are model-authored code run on the daemon, and this deployment keeps the model off the host ([security].model_host_access = "sandboxed"). Use a scheduled model turn instead.',
              },
            ],
            isError: true,
          };
        }
        if (!isMirrorSession(ctx.sessionKey)) {
          return err("refresh scripts are only available in a Mirror session");
        }
        const store = new RefreshScriptStore(ctx.dataDir);
        try {
          if (
            store.countArmedBySession(ctx.sessionKey) >= 10 &&
            !store.findArmedByName(ctx.sessionKey, args.name)
          ) {
            return err("this session already has 10 armed refresh scripts — cancel one first");
          }
          // Validate by running for real: script executes in the sandboxed
          // subprocess, output must pass the update_mirror_content schema,
          // and the apply lands NOW (fresh widget + proven end-to-end).
          const run = await runRefreshScriptSource(args.script);
          if (!run.ok) {
            return err(`script NOT armed — first run failed: ${run.error}. Fix and retry.`);
          }
          const applied = applyMirrorRefresh(ctx.dataDir, ctx.config, run.value);
          if (!applied.ok) {
            return err(`script NOT armed — ${applied.error}. Fix the returned object and retry.`);
          }
          const prior = store.findArmedByName(ctx.sessionKey, args.name);
          if (prior) store.cancel(prior.id, ctx.sessionKey);
          const s = store.create({
            sessionKey: ctx.sessionKey,
            name: args.name,
            brief: args.brief,
            script: args.script,
            applyKind: "mirror_content",
            intervalMs: args.interval_minutes * 60_000,
          });
          return ok(
            [
              `armed refresh script ${s.id} (${s.name}) — every ${args.interval_minutes}m, zero model turns.${prior ? ` Replaced ${prior.id}.` : ""}`,
              `First run applied clean: ${applied.summary}`,
              `If a cron currently refreshes this widget via a model turn, cancel it now — the script owns the refresh.`,
            ].join("\n"),
          );
        } finally {
          store.close();
        }
      },
    },
    {
      name: "list_refresh_scripts",
      description:
        "List this session's deterministic refresh scripts: cadence, last run/apply, and any lastError (a persistently failing script needs a rewrite via set_refresh_script or retirement via cancel_refresh_script).",
      inputSchema: z.object({}),
      handler: async () => {
        const store = new RefreshScriptStore(ctx.dataDir);
        try {
          const all = store.listBySession(ctx.sessionKey);
          if (all.length === 0) return ok("no refresh scripts");
          const lines = all.map((s) => {
            const failing =
              s.consecutiveFailures > 0 ? ` — FAILING ${s.consecutiveFailures}× (backing off)` : "";
            const last =
              s.lastOkMs > 0 ? ` — last ok ${new Date(s.lastOkMs).toISOString()}` : " — never ran";
            const err_ = s.lastError ? `\n  LAST ERROR: ${s.lastError}` : "";
            return `• ${s.id} [${s.status}] ${s.name} — every ${Math.round(s.intervalMs / 60_000)}m${last}${failing}${err_}\n  brief: ${s.brief.slice(0, 140)}`;
          });
          return ok(lines.join("\n"));
        } finally {
          store.close();
        }
      },
    },
    {
      name: "cancel_refresh_script",
      description:
        "Retire a deterministic refresh script (the widget is gone, or the refresh should go back to being a model turn).",
      inputSchema: z.object({ script_id: z.string() }),
      handler: async ({ script_id }) => {
        const store = new RefreshScriptStore(ctx.dataDir);
        try {
          const s = store.get(script_id);
          if (!s || s.sessionKey !== ctx.sessionKey)
            return err(`no refresh script ${script_id} in this session`);
          return store.cancel(script_id, ctx.sessionKey)
            ? ok(`canceled ${script_id} (${s.name})`)
            : err(`refresh script ${script_id} is already ${s.status}`);
        } finally {
          store.close();
        }
      },
    },
  ];
}
