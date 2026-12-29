/**
 * How a finished tool job reaches the conversation that started it.
 *
 * The runner that ran it, the process that failed to start one, and the
 * minute sweep that finds one nobody reported each wrote this text and
 * scheduled it themselves, in four slightly different ways, and none of them
 * joined a wake-up already waiting. It is built from the job's row, which all
 * of them have, and goes the way a sub-agent's result does
 * (agents/messages.ts).
 */
import { TOOL_JOB_HEAD, queueCompletionWakeUp } from "../agents/messages.ts";
import type { CronStore } from "../cron/store.ts";
import type { BgJob, BgJobStore } from "./store.ts";

/** Someone is usually waiting for this one thing: sooner than an agent's. */
const TOOL_JOB_DELAY_MS = 2_000;

const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff|bmp)$/i;

function whatToDo(job: Pick<BgJob, "status" | "resultPath" | "errorText">): string {
  if (job.status === "done") {
    // The picture is not shown to the model. When it was, the model described
    // it as if the person could see it too, and never sent it.
    return job.resultPath && IMAGE.test(job.resultPath)
      ? `MANDATORY NEXT ACTION: the user has NOT seen this image yet — it only exists on disk. Call send_attachment("${job.resultPath}") right now to deliver it. Do NOT describe it in text as if the user is looking at it; you can add a one-line caption alongside the send_attachment call if you want.`
      : "The user is waiting. If this produced a file (audio/video/PDF/etc.), call send_attachment with the saved path. Otherwise relay the result inline in Edmund's voice.";
  }
  // A credits refusal carries its own exact instructions (do not retry, send
  // the top-up link), which the general advice would contradict.
  return job.errorText?.includes("GENERATION REFUSED")
    ? "The user is waiting. Follow the instructions in the refusal above exactly."
    : `The user is waiting. Apologize briefly ("that didn't work" / "site was acting up") and suggest a retry or alternative.`;
}

function toolJobMessage(
  job: Pick<BgJob, "id" | "toolName" | "status" | "resultPath" | "resultSummary" | "errorText">,
): string {
  const done = job.status === "done";
  return [
    done
      ? `${TOOL_JOB_HEAD} finished (status: done).`
      : `${TOOL_JOB_HEAD} FAILED (status: failed).`,
    "",
    `Job id: ${job.id}`,
    `Tool: ${job.toolName}`,
    "",
    done
      ? job.resultSummary || "(it left no summary)"
      : `Error: ${job.errorText || "(it left no error)"}`,
    "",
    whatToDo(job),
  ].join("\n");
}

/**
 * Wake the conversation for a job that has settled, once. The stamp comes
 * after the wake-up is on disk: a process that dies between the two is made
 * good by the sweep.
 */
export function wakeForToolJob(
  store: Pick<BgJobStore, "get" | "markWakeFired">,
  crons: Pick<CronStore, "coalesceOnce" | "cancelPokes">,
  id: string,
): boolean {
  const job = store.get(id);
  if (!job || job.wakeFiredAt !== null || (job.status !== "done" && job.status !== "failed")) {
    return false;
  }
  queueCompletionWakeUp(crons, job.sessionKey, toolJobMessage(job), TOOL_JOB_DELAY_MS);
  store.markWakeFired(id);
  return true;
}
