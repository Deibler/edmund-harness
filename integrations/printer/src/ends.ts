import { type ErrorDb, decodeDeviceError, describeError } from "./hms.ts";
import type { PrinterState } from "./report.ts";
import type { Job, JobStatus } from "./store.ts";
import { formatMinutes, statusLine } from "./watches.ts";

/**
 * How a print ended, and what its conversation is told.
 *
 * People run this printer too. They stop a print at the printer when a first
 * layer looks wrong and say nothing; sometimes they start the same print
 * again a minute later, sometimes they walk away; they print their own
 * things from the printer's screen, Bambu Handy or Bambu Studio. None of
 * that is an error, and none of it is Edmund's doing, so each is named for
 * what it was. The printer says FAILED for all of them and only afterwards
 * says why (measured: "The task was canceled" 3 to 28 seconds later), which
 * is why the first report of an end is never the whole story.
 *
 * One end, one message. A start used to set three wake-ups that all fired on
 * a stop (the state changed, the print stopped, an error appeared), the
 * second of them telling Edmund to say the print was done.
 */

/** Print errors that mean the task was cancelled: by a person at the printer, or by Edmund on an approved cancel. */
export const CANCEL_CODES = [0x0300400c, 0x0500400e];

/** How long after FAILED the printer is given to say why. The slowest seen was 28 s. */
export const CAUSE_WAIT_MS = 60_000;

export type End =
  | { how: "finished" }
  /** Cancelled at the printer or in Bambu's apps; `byEdmund` when it was his own approved cancel. */
  | { how: "stopped"; byEdmund: boolean }
  /** The printer stopped it and named a fault. */
  | { how: "fault"; text: string }
  /** FAILED, and nothing said about why within the wait. */
  | { how: "no_reason" }
  /** Nobody was watching: what the printer says about it now. */
  | { how: "unseen"; printerSays: "finished" | "failed" | "moved_on" };

/** Where a print had got to, from the last report in which it was still running. */
export type Reached = { percent: number | null; layer: number | null; totalLayers: number | null };

export function reached(last: PrinterState | null): Reached {
  return {
    percent: last?.percent ?? null,
    layer: last?.layer ?? null,
    totalLayers: last?.totalLayers ?? null,
  };
}

/** Why a print that stopped short stopped, as far as the printer has said; null while it has not. */
export function causeOf(st: PrinterState, db: ErrorDb, edmundCancelled: boolean): End | null {
  if (!st.printError) return null;
  if (CANCEL_CODES.includes(st.printError)) return { how: "stopped", byEdmund: edmundCancelled };
  const e = decodeDeviceError(st.printError, db);
  return {
    how: "fault",
    text: e
      ? describeError(e)
      : `print error ${st.printError.toString(16).toUpperCase().padStart(8, "0")}`,
  };
}

export function statusFor(end: End): JobStatus {
  switch (end.how) {
    case "finished":
      return "finished";
    case "stopped":
      return "cancelled";
    case "fault":
    case "no_reason":
      return "failed";
    case "unseen":
      return end.printerSays === "finished"
        ? "finished"
        : end.printerSays === "failed"
          ? "failed"
          : "ended";
  }
}

function howFar(at: Reached, ranMs: number | null): string {
  const parts: string[] = [];
  if (at.percent !== null) parts.push(`at ${at.percent}%`);
  if (at.layer !== null && at.totalLayers) parts.push(`(layer ${at.layer} of ${at.totalLayers})`);
  if (ranMs !== null && ranMs > 0) parts.push(`${formatMinutes(ranMs / 60_000)} in`);
  return parts.join(" ");
}

/** The line kept on the job: what happened and how far it had got. Empty for a print that finished. */
export function endNote(end: End, at: Reached, ranMs: number | null): string {
  const far = howFar(at, ranMs);
  switch (end.how) {
    case "finished":
      return "";
    case "stopped":
      return end.byEdmund
        ? `Cancelled by Edmund on an approved cancel${far ? `, ${far}` : ""}.`
        : `Stopped at the printer by a person${far ? `, ${far}` : ""}.`;
    case "fault":
      return `The printer stopped it${far ? ` ${far}` : ""}: ${end.text}`;
    case "no_reason":
      return `It stopped${far ? ` ${far}` : ""} and the printer gave no reason.`;
    case "unseen":
      return end.printerSays === "finished"
        ? ""
        : end.printerSays === "failed"
          ? "It stopped short while Edmund was not watching; the printer still shows it as stopped."
          : "How this print ended was not seen: the printer had moved on by the time anyone looked.";
  }
}

/** What the print's conversation is told when it ends: what happened, precisely, and what to do about it. */
export function endReport(v: {
  job: Job;
  end: End;
  at: Reached;
  ranMs: number | null;
  now: PrinterState | null;
  url: string;
  approver: string;
  hasPhoto: boolean;
}): string {
  const { job, end } = v;
  const who = job.requester || "the person who asked";
  const far = howFar(v.at, v.ranMs);
  const photo = v.hasPhoto ? " A photo is attached." : "";
  const record =
    "Then record how it went in a line with print_job update outcome, so the next print like it starts from that.";
  const lines: string[] = [];
  switch (end.how) {
    case "finished":
      lines.push("[Printer] The print finished.");
      break;
    case "stopped":
      lines.push(
        end.byEdmund
          ? `[Printer] "${job.title}" was cancelled, as approved${far ? `, ${far}` : ""}.`
          : `[Printer] "${job.title}" was stopped at the printer${far ? ` ${far}` : ""}. A person there cancelled it; the printer reports no fault of its own.`,
      );
      break;
    case "fault":
      lines.push(
        `[Printer] "${job.title}" stopped${far ? ` ${far}` : ""}. The printer reports: ${end.text}`,
      );
      break;
    case "no_reason":
      lines.push(
        `[Printer] "${job.title}" stopped${far ? ` ${far}` : ""}, and the printer has given no reason since.`,
      );
      break;
    case "unseen":
      lines.push(
        end.printerSays === "finished"
          ? `[Printer] "${job.title}" finished while Edmund was being restarted; the printer shows it finished.`
          : end.printerSays === "failed"
            ? `[Printer] "${job.title}" stopped short while Edmund was being restarted; the printer shows it stopped and nobody saw why.`
            : `[Printer] "${job.title}" is over, and nobody saw how it ended: the printer had moved on by the time Edmund looked.`,
      );
      break;
  }
  if (v.now) lines.push(`Now: ${statusLine(v.now)}.`);
  lines.push(
    `This is print job ${job.id}${job.requester ? `, for ${job.requester}` : ""}${job.attempts > 1 ? `, attempt ${job.attempts}` : ""}.${v.url ? ` Its page: ${v.url}` : ""}${photo}`,
  );
  switch (end.how) {
    case "finished":
      lines.push(
        `Look at the photo against what you sliced before you say anything: is all of it there, are the colors where they belong, any strings, gaps, lifted corners or a rough top. Tell ${who} it is done, send the photo and say what you see. ${record} The timelapse lands on the page in a few minutes. Ask ${v.approver} to take it off the plate when they can.`,
      );
      break;
    case "stopped":
      lines.push(
        end.byEdmund
          ? `Tell ${who} it is cancelled. The plate may need clearing before anything else prints.`
          : `You did not stop it and there is nothing for you to do at the printer. Tell ${who} plainly that it was stopped at the printer and how far it had got. If nobody has said why, ask whoever was at the printer in one line (a bad first layer, the wrong color, the printer was needed): the answer is what the next try has to fix. Do not start it again yourself. If someone starts it again at the printer you will be told and it will be followed like any print; printing it again from here needs a new job and a new yes. ${record}`,
      );
      break;
    case "fault":
    case "no_reason":
      lines.push(
        `Read printer_status for what the printer says now, look at the photo, and tell ${v.approver} what it says and what you see: it likely needs hands at the printer. Tell ${who} it stopped and that you are on it. Do not cancel, resume or start anything without a yes. ${record}`,
      );
      break;
    case "unseen":
      lines.push(
        end.printerSays === "finished"
          ? `The photo was taken just now, so the plate may already be cleared. Tell ${who} it is done. ${record}`
          : `Ask ${v.approver} how it came out before telling ${who} anything about the result. ${record}`,
      );
      break;
  }
  return lines.join("\n");
}

/** What the print's conversation is told when a person starts its print again at the printer. */
export function restartReport(v: {
  job: Job;
  /** The note from the end before this start. */
  before: string;
  now: PrinterState;
  url: string;
  wakeUps: string;
}): string {
  const who = v.job.requester || "the person who asked";
  return [
    `[Printer] "${v.job.title}" was started again at the printer by a person, not by you.${v.before ? ` Before that: ${v.before}` : ""}`,
    `Now: ${statusLine(v.now)}.`,
    `This is print job ${v.job.id}${v.job.requester ? `, for ${v.job.requester}` : ""}, attempt ${v.job.attempts}.${v.url ? ` Its page: ${v.url}` : ""}`,
    `Wake-ups set: ${v.wakeUps}.`,
    `A print someone starts at the printer needs no approval from anyone; do not ask for one. Tell ${who} it is running again if they would want to know, and say that it was restarted at the printer.`,
  ].join("\n");
}

/**
 * How prints sliced with one process preset have gone on this printer, in a
 * sentence, for the next slice with it. Null until there are a few to speak
 * of. A stop in the first twentieth of a print is a first layer someone did
 * not like.
 */
export function trackRecord(
  jobs: Array<Pick<Job, "status" | "startedMs" | "endedMs" | "estimateS" | "endPercent">>,
  preset: string,
): string | null {
  const ran = jobs.filter((j) => j.startedMs !== null && j.status !== "printing");
  if (ran.length < 3) return null;
  const finished = ran.filter((j) => j.status === "finished").length;
  const stopped = ran.filter((j) => j.status === "cancelled");
  const early = stopped.filter((j) => {
    if (j.endPercent !== null) return j.endPercent <= 5;
    if (j.startedMs === null || j.endedMs === null || j.estimateS <= 0) return false;
    return (j.endedMs - j.startedMs) / 1000 / j.estimateS <= 0.05;
  }).length;
  const faults = ran.filter((j) => j.status === "failed").length;
  const parts = [`${finished} of ${ran.length} prints finished`];
  if (stopped.length)
    parts.push(
      `${stopped.length} ${stopped.length === 1 ? "was" : "were"} stopped at the printer by a person${early ? ` (${early} in the first 5%, which is a first layer someone did not like)` : ""}`,
    );
  if (faults) parts.push(`${faults} stopped on a printer fault`);
  return `With "${preset}" on this printer: ${parts.join("; ")}.`;
}
