import { z } from "zod";
import { isWithin, threadOf } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const CheckInput = z.object({
  // Named `job_id` because that is what the system prompt documents
  // (`check_bg_job(job_id)`) and what every log line calls it. It was `id`,
  // so the model wrote what it had been told and the call was rejected.
  job_id: z.string().describe("Background job id from an async CF tool call."),
});

export function backgroundTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "check_bg_job",
      description:
        "Check the status of a background tool job (from an async CF tool call). Returns status (pending/running/done/failed), tool name, result path, and summary if finished. You normally don't need this — completed jobs fire an automatic wake-up event with the result already included; `read_job` with no job lists them all.",
      inputSchema: CheckInput,
      handler: (args) => {
        const job = ctx.bgJobs.get(args.job_id);
        // A job belongs to the session that started it. Another session's id
        // reads as unknown rather than as forbidden, so existence does not leak.
        if (!job || !isWithin(job.sessionKey, threadOf(ctx))) {
          return {
            content: [{ type: "text", text: `No bg job with id ${args.job_id}` }],
            isError: true,
          };
        }
        const dur =
          job.startedAt && job.finishedAt
            ? `${Math.round((job.finishedAt - job.startedAt) / 1000)}s`
            : job.startedAt
              ? `${Math.round((Date.now() - job.startedAt) / 1000)}s running`
              : "pending";
        const lines = [
          `Job ${job.id} (${job.toolName})`,
          `  status: ${job.status}`,
          `  duration: ${dur}`,
        ];
        if (job.resultPath) lines.push(`  result: ${job.resultPath}`);
        if (job.errorText) lines.push(`  error: ${job.errorText}`);
        if (job.resultSummary) lines.push(``, job.resultSummary);
        return { content: [{ type: "text", text: lines.join("\n") }] };
      },
    },
  ];
}
