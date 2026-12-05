/**
 * Ghost decision MCP server — the structured-output channel for ghost ticks.
 *
 * The ghost used to emit its decision as raw JSON in its final text, which
 * was fragile (one parse error ate a real fire). Now the tick runs as a
 * tool-using agent and ends by CALLING `submit_decision` — the schema is
 * enforced at the tool layer, so a malformed decision is rejected back to
 * the model to retry instead of silently becoming act:false.
 *
 * The server writes the validated decision to GHOST_DECISION_PATH (set by
 * think.ts in this server's env) and the parent reads it after the spawn
 * exits. Stdout text becomes a fallback channel only.
 */

import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { protectStdout } from "../util/stdio-safety.ts";
import {
  type TimeGuard,
  forcedRefusal,
  parseEasternWallClock,
  parseForcedMode,
  validateFireTime,
} from "./mcp-server-validate.ts";

const DECISION_PATH = process.env.GHOST_DECISION_PATH;

/** Session active-hours, passed by think.ts so fire_at_ms can be validated
 *  AT SUBMIT TIME — the model gets a tool error and retries with a fixed
 *  time, instead of the harness silently moving (or dropping) the fire. */
const TIME_GUARD: TimeGuard = (() => {
  try {
    const raw = process.env.GHOST_TIME_GUARD;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.activeHours) || typeof parsed.timezone !== "string")
      return null;
    return parsed;
  } catch {
    return null;
  }
})();

/** Set by think.ts on a tick the operator asked for (see forcedRefusal). */
const FORCED = parseForcedMode(process.env.GHOST_FORCED);

const server = new McpServer({ name: "ghost", version: "1.0.0" });

server.tool(
  "submit_decision",
  "Submit your tick decision. Call this EXACTLY ONCE as your final action — it is the only output that counts (your text output is ignored). act:false with snooze_hours when nothing can change until the user acts; act:true with a brief (and any staged context_files) when the main model should be woken.",
  {
    act: z.boolean().describe("true = wake the main model with your brief; false = no move now."),
    reason: z
      .string()
      .optional()
      .describe("act:false only — short explanation (logged, and shown to future-you)."),
    snooze_hours: z
      .number()
      .min(0)
      .optional()
      .describe(
        "act:false only — hours before this chat should be looked at again. Set it whenever your reason implies nothing changes until the user acts ('ball in their court', 'they're away'). Any new inbound voids it early.",
      ),
    fire_at_local: z
      .string()
      .optional()
      .describe(
        "act:true — PREFERRED way to say when: the wall-clock time in Eastern as 'YYYY-MM-DD HH:MM' (e.g. '2026-10-24 18:15'). The harness converts it, daylight saving included. Overrides fire_at_ms. Must fall inside the active-hours window.",
      ),
    fire_at_ms: z
      .number()
      .optional()
      .describe(
        "act:true — unix-ms when the main model should be invoked, if you did not give fire_at_local. Omit both for 'now'. COMPUTE AS now(epoch-ms) + offset using the TIME_CONTEXT anchors — never build an absolute epoch from a calendar date (that has landed a year in the past). Hand-computed epochs have also landed an hour off around daylight saving: prefer fire_at_local.",
      ),
    brief: z
      .string()
      .optional()
      .describe(
        "act:true — the paragraph the main model wakes up with: the moment, the why-now, the specific hook, the suggested move shape. Reference any files you staged.",
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        'act:true — short labels. Use "safety-followup" for a check-in after someone said they are in crisis, severely depressed or unsafe: it fires at exactly the time you set, never later, and without the settings footer.',
      ),
    expires_at_ms: z
      .number()
      .optional()
      .describe(
        "act:true — when this brief stops being worth firing. Omit for fire+24h. Same rule as fire_at_ms: now(epoch-ms) + offset, never a hand-built calendar epoch.",
      ),
    confidence: z.enum(["low", "medium", "high"]).optional(),
    context_files: z
      .array(z.string())
      .optional()
      .describe(
        "act:true — ABSOLUTE paths of work you staged in the brownnose workspace (drafts, research) for the main model to pick up at fire time.",
      ),
  },
  (args) => {
    if (!DECISION_PATH) {
      return {
        content: [{ type: "text" as const, text: "GHOST_DECISION_PATH not set — decision lost" }],
        isError: true,
      };
    }
    const refusal = forcedRefusal(FORCED, args.act);
    if (refusal) {
      return { content: [{ type: "text" as const, text: refusal }], isError: true };
    }
    if (args.act && (!args.brief || args.brief.trim().length === 0)) {
      return {
        content: [
          {
            type: "text" as const,
            text: "act:true requires a non-empty brief — the main model wakes up with nothing otherwise. Retry with a brief.",
          },
        ],
        isError: true,
      };
    }
    // Sent as soon as the brief is ready: the harness sets the time, so a
    // time the model gave anyway is dropped here instead of failing the call.
    const sendsNow = FORCED === "asap";
    let fireAtMs = sendsNow ? undefined : args.fire_at_ms;
    if (args.act && args.fire_at_local && !sendsNow) {
      const parsed = parseEasternWallClock(args.fire_at_local);
      if (parsed === null) {
        return {
          content: [
            {
              type: "text" as const,
              text: `fire_at_local "${args.fire_at_local}" is not 'YYYY-MM-DD HH:MM'. Retry in that shape (Eastern wall-clock time).`,
            },
          ],
          isError: true,
        };
      }
      fireAtMs = parsed;
    }
    if (args.act) {
      const timeErr = validateFireTime(
        fireAtMs,
        sendsNow ? undefined : args.expires_at_ms,
        Date.now(),
        TIME_GUARD,
      );
      if (timeErr) {
        return { content: [{ type: "text" as const, text: timeErr }], isError: true };
      }
    }
    // Normalize to the camelCase shape think.ts's decision reader expects.
    const decision = {
      act: args.act,
      reason: args.reason,
      snoozeHours: args.snooze_hours,
      fireAtMs,
      brief: args.brief,
      tags: args.tags,
      expiresAtMs: sendsNow ? undefined : args.expires_at_ms,
      confidence: args.confidence,
      contextFiles: args.context_files,
    };
    writeFileSync(DECISION_PATH, JSON.stringify(decision));
    return {
      content: [
        {
          type: "text" as const,
          text: "decision recorded — you are done; end your turn now.",
        },
      ],
    };
  },
);

// stdout is the JSON-RPC transport here too.
protectStdout();
await server.connect(new StdioServerTransport());
