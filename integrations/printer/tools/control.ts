import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { type PrinterKit, text } from "./kit.ts";

/** Moving the printer. The daemon checks the yes again before it does. */
export function controlTools(kit: PrinterKit): ToolDef[] {
  const { ctx, configured, notReady, access, approver, withStore } = kit;
  return [
    {
      name: "print_start",
      description: `Start an approved print job. Only works from the conversation that asked for it, after ${approver}'s yes, with the approved filament loaded, and after you looked at the plate (frame_id from printer_camera taken after the yes); it then runs its own independent check that the plate is empty, unless ${approver} has just confirmed it from your photo (print_request_approval action "plate"). Returns the live page link to send the person who asked.`,
      inputSchema: z.object({
        job_id: z.number().int(),
        frame_id: z
          .number()
          .int()
          .describe(
            "A printer_camera frame_id taken after the yes, in which you saw an empty plate.",
          ),
      }),
      handler: async (args) => {
        if (!configured) return notReady();
        try {
          const r = await access().start(args.job_id, ctx.sessionKey, args.frame_id);
          if (!r.ok) return text(`Not started:\n- ${r.problems.join("\n- ")}`, true);
          return text(
            `${r.message}\nSend ${withStore((s) => s.job(args.job_id)?.requester) || "them"} the page link now.`,
          );
        } catch (e) {
          return text(`Not started: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "print_control",
      description: `Cancel or resume a print (each only after ${approver} says yes to an ask from print_request_approval), or turn the chamber light on or off. There is no pause: Edmund never pauses a print.`,
      inputSchema: z.object({
        action: z.enum(["cancel", "resume", "light_on", "light_off"]),
        job_id: z.number().int().optional(),
      }),
      handler: async (args) => {
        if (!configured) return notReady();
        try {
          if (args.action === "light_on" || args.action === "light_off") {
            await access().light(args.action === "light_on");
            return text(`Chamber light ${args.action === "light_on" ? "on" : "off"}.`);
          }
          if (args.action !== "cancel" && args.action !== "resume") {
            return text(
              "Only cancel, resume and the light exist here. Edmund never pauses a print.",
              true,
            );
          }
          const r = await access().control(args.action, ctx.sessionKey, args.job_id ?? null);
          return text(
            r.ok
              ? r.message
              : `${r.message}${r.problems?.length ? `\n- ${r.problems.join("\n- ")}` : ""}`,
            !r.ok,
          );
        } catch (e) {
          return text((e as Error).message, true);
        }
      },
    },
  ];
}
