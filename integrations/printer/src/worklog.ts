import { SAME_COLOR, colorDistance, colorName } from "./color.ts";
import { type PrinterState, type Tray, isActive } from "./report.ts";
import { type Job, OVER, type Work, type WorkFilament } from "./store.ts";

/**
 * The shared work log: what each conversation is making on the printer, for
 * whom, and in which colors.
 *
 * Until it existed, a conversation knew only its own prints. One would plan
 * a part in white while another had the AMS loaded in green, blue and red
 * for a set of ornaments, and neither Edmund nor the person he was talking
 * to could say why the spools had changed. So a conversation files an entry
 * before it starts on a print, and every conversation reads all of them.
 *
 * A conversation writes three things: what the print is, who it is for and
 * the colors it means to use. Everything else is derived, so the log stays
 * true without anyone keeping it up: where an entry stands comes from its
 * jobs, the colors of a sliced print from its file, what is loaded from the
 * printer, and an entry nobody is working on lapses on its own.
 */

/**
 * True when the print the printer names is this job's. A start over the LAN
 * names the task after the job; one sent through Bambu Connect is named by
 * the printer, and that name is kept on the job.
 */
export function runs(
  job: Pick<Job, "title" | "remoteName">,
  st: Pick<PrinterState, "taskName">,
): boolean {
  return (
    !!st.taskName &&
    (st.taskName === job.title || (!!job.remoteName && st.taskName === job.remoteName))
  );
}

export type WorkPhase = "planned" | "waiting" | "printing" | "done" | "dropped" | "lapsed";

/** Work that is not printing and that nobody has touched for this long has lapsed. */
export const LAPSE_MS = 48 * 3600_000;
/** Finished work stays in the log this long: it is why the spools it used are still loaded. */
const DONE_SHOWN_MS = 24 * 3600_000;
const SHOWN = 10;

const lastActivity = (w: Work, jobs: Job[]) =>
  Math.max(w.touchedMs, ...jobs.map((j) => j.updatedMs));

/** Where an entry stands, from its jobs and from how long it has been left alone. */
export function workPhase(w: Work, jobs: Job[], now: number): WorkPhase {
  if (w.closedMs !== null) return "dropped";
  if (jobs.some((j) => j.status === "starting" || j.status === "printing")) return "printing";
  const pending = jobs.some((j) => !OVER.includes(j.status));
  const printed = jobs.some((j) => j.status === "finished" || j.status === "ended");
  if (!pending && printed) return "done";
  if (now - lastActivity(w, jobs) > LAPSE_MS) return "lapsed";
  return jobs.length > 0 ? "waiting" : "planned";
}

/** An entry someone is still working on: it is what the printer and the AMS are spoken for. */
const isCurrent = (phase: WorkPhase) =>
  phase === "planned" || phase === "waiting" || phase === "printing";

/**
 * The filaments an entry needs: those of its sliced jobs that have not
 * printed yet, since a file says exactly what it uses; for work that is all
 * printed, everything it used; and only before anything is sliced, the
 * colors its conversation filed.
 */
export function workFilaments(w: Work, jobs: Job[]): WorkFilament[] {
  const ahead = jobs.filter((j) => !OVER.includes(j.status));
  const from = ahead.length > 0 ? ahead : jobs;
  if (from.length === 0) return w.filaments;
  const seen = new Map<string, WorkFilament>();
  for (const j of from) {
    for (const n of j.needs) {
      const key = `${n.type.toUpperCase()}/${n.color.toUpperCase()}`;
      if (!seen.has(key)) seen.set(key, { type: n.type, color: n.color });
    }
  }
  return [...seen.values()];
}

/** The loaded tray that would print this filament: the same material, and the same color to the eye. */
export function trayHolding(f: WorkFilament, trays: Tray[]): Tray | null {
  let best: Tray | null = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const t of trays) {
    if (!t.loaded || t.type.trim().toUpperCase() !== f.type.trim().toUpperCase()) continue;
    const d = colorDistance(t.color, f.color);
    if (d < bestD) {
      best = t;
      bestD = d;
    }
  }
  return best && bestD <= SAME_COLOR ? best : null;
}

const JOB_WORDS: Record<Job["status"], string> = {
  draft: "sliced, nobody asked yet",
  awaiting_approval: "waiting for a yes",
  approved: "approved, not started",
  declined: "declined",
  starting: "starting",
  printing: "printing",
  finished: "finished",
  failed: "failed",
  cancelled: "cancelled",
  ended: "over, its end not seen",
};

function jobsLine(jobs: Job[]): string {
  const by = new Map<string, number[]>();
  for (const j of jobs) by.set(JOB_WORDS[j.status], [...(by.get(JOB_WORDS[j.status]) ?? []), j.id]);
  return [...by]
    .map(([words, ids]) => `${ids.length > 1 ? "jobs" : "job"} ${ids.join(", ")} ${words}`)
    .join("; ");
}

const when = (ms: number) =>
  new Date(ms).toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

const PHASE_ORDER: WorkPhase[] = ["printing", "waiting", "planned", "done"];

/**
 * The log as every conversation reads it: each piece of current work and
 * what was printed in the last day, the filament each needs and whether it
 * is loaded, what each loaded spool is for, and what changed in the AMS.
 * `trays` is null when the printer cannot be read.
 */
export function describeWorklog(v: {
  works: Work[];
  /** The jobs filed under those entries. */
  jobs: Job[];
  trays: Tray[] | null;
  now: number;
  /** The conversation reading it, to mark its own entries. */
  session: string;
  changes: Array<{ ms: number; detail: string }>;
  /** What the printer is doing, when it can be read: to say whose print is on it. */
  printer?: PrinterState | null;
  /** Prints the printer ran that Edmund did not start (store.outsidePrints), newest first. */
  outside?: Array<{ ms: number; kind: string; detail: string }>;
}): string {
  const jobsOf = (w: Work) => v.jobs.filter((j) => j.workId === w.id);
  const shown = v.works
    .map((w) => ({ w, jobs: jobsOf(w), phase: workPhase(w, jobsOf(w), v.now) }))
    .filter(
      (e) =>
        isCurrent(e.phase) ||
        (e.phase === "done" && v.now - lastActivity(e.w, e.jobs) < DONE_SHOWN_MS),
    )
    .sort((a, b) => PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) || b.w.id - a.w.id);
  const head =
    "Print work log, shared by every conversation (file yours with print_worklog before you start on a print):";
  const lines: string[] = [];
  const uses = new Map<number, number[]>();
  for (const e of shown.slice(0, SHOWN)) {
    const mine = e.w.sessionKey === v.session;
    lines.push(
      `#${e.w.id} "${e.w.title}"${e.w.who ? ` for ${e.w.who}` : ""}, ${mine ? "this conversation" : "another conversation"}: ${e.phase}${e.jobs.length ? ` (${jobsLine(e.jobs)})` : " (nothing sliced yet)"}.${e.w.summary ? ` ${e.w.summary}` : ""}`,
    );
    const filaments = workFilaments(e.w, e.jobs);
    if (filaments.length === 0) continue;
    const parts = filaments.map((f) => {
      const name = `${colorName(f.color)} ${f.type}`;
      if (!v.trays) return name;
      const tray = trayHolding(f, v.trays);
      if (tray && isCurrent(e.phase))
        uses.set(tray.trayId, [...(uses.get(tray.trayId) ?? []), e.w.id]);
      return tray ? `${name} (in ${tray.label})` : `${name} (NOT LOADED)`;
    });
    lines.push(`  ${e.phase === "done" ? "Used" : "Filament"}: ${parts.join(", ")}.`);
  }
  if (shown.length > SHOWN) lines.push(`(and ${shown.length - SHOWN} more)`);
  if (lines.length === 0) lines.push("Nothing is filed: nobody is working on a print.");
  if (v.trays && shown.some((e) => isCurrent(e.phase))) {
    const loaded = v.trays.filter((t) => t.loaded);
    lines.push(
      `What is loaded, and what it is for: ${loaded
        .map((t) => {
          const ids = uses.get(t.trayId) ?? [];
          return `${t.label} ${colorName(t.color)} ${t.type}: ${ids.length ? ids.map((id) => `#${id}`).join(", ") : "no current work"}`;
        })
        .join("; ")}.`,
    );
  }
  if (v.changes.length) {
    lines.push(
      `AMS changes, newest first: ${v.changes.map((c) => `${when(c.ms)}, ${c.detail}`).join("; ")}.`,
    );
  }
  // Whose print is on the printer. People also print from the printer's
  // screen, Bambu Handy and Bambu Studio, and those are nobody's job here.
  if (v.printer && isActive(v.printer)) {
    const st = v.printer;
    const job = v.jobs.find(
      (j) => (j.status === "printing" || j.status === "starting") && runs(j, st),
    );
    const where = `${st.percent !== null ? `${st.percent}%` : st.stateLabel}${st.remainingMin !== null ? `, about ${Math.round(st.remainingMin)} min left` : ""}`;
    lines.push(
      job
        ? `On the printer now: job ${job.id}${job.workId !== null ? ` of work #${job.workId}` : ""} (${where})${job.attempts > 1 ? `, started again at the printer by a person (attempt ${job.attempts})` : ""}.`
        : `On the printer now: "${st.taskName || "a print"}" (${where}), which is not one of Edmund's jobs. A person started it at the printer, in Bambu Handy or in Bambu Studio, so the printer and whatever it uses are taken until it ends, and nobody here was asked.`,
    );
  }
  if (v.outside?.length) {
    lines.push(
      `Prints nobody asked Edmund for, newest first: ${v.outside.map((o) => `${when(o.ms)}, ${o.detail}`).join("; ")}. Spools loaded for those are a person's doing, not a mistake.`,
    );
  }
  return [head, ...lines].join("\n");
}

/* ── what the AMS held, and what changed ──────────────────────────────── */

/** As much of a tray as says what a person would see in the slot. */
export type SlimTray = {
  trayId: number;
  label: string;
  loaded: boolean;
  type: string;
  color: string;
};

export const slimTrays = (trays: Tray[]): SlimTray[] =>
  trays.map((t) => ({
    trayId: t.trayId,
    label: t.label,
    loaded: t.loaded,
    type: t.type,
    color: t.color,
  }));

const holds = (t: SlimTray) => (t.loaded ? `${colorName(t.color)} ${t.type}` : "empty");

/** Each slot whose spool is different, in words: "AMS 1 slot 1: white PLA to green PLA". */
export function amsChanges(before: SlimTray[], after: SlimTray[]): string[] {
  const out: string[] = [];
  for (const a of after) {
    const b = before.find((t) => t.trayId === a.trayId);
    if (!b) continue;
    const same =
      b.loaded === a.loaded &&
      (!a.loaded ||
        (b.type.toUpperCase() === a.type.toUpperCase() &&
          b.color.toUpperCase() === a.color.toUpperCase()));
    if (!same) out.push(`${a.label}: ${holds(b)} to ${holds(a)}`);
  }
  return out;
}

/**
 * The entry a slice or a new job in this conversation belongs to: the one
 * named, or the conversation's only current one. An error, in words for the
 * model, when there is none to file under or more than one to choose from.
 */
export function workFor(v: {
  works: Work[];
  jobs: Job[];
  session: string;
  workId?: number;
  now: number;
}): { work: Work } | { error: string } {
  const mine = v.works.filter((w) => w.sessionKey === v.session);
  if (v.workId !== undefined) {
    const named = v.works.find((w) => w.id === v.workId);
    if (!named) return { error: `There is no work log entry #${v.workId}.` };
    if (named.sessionKey !== v.session)
      return {
        error: `Work #${v.workId} belongs to another conversation. File this conversation's own with print_worklog submit.`,
      };
    if (named.closedMs !== null)
      return {
        error: `Work #${v.workId} was closed. File the new work with print_worklog submit.`,
      };
    return { work: named };
  }
  const current = mine.filter((w) =>
    isCurrent(
      workPhase(
        w,
        v.jobs.filter((j) => j.workId === w.id),
        v.now,
      ),
    ),
  );
  if (current.length === 1) return { work: current[0]! };
  if (current.length === 0)
    return {
      error:
        "This print is not in the work log yet. File it first with print_worklog submit: what it is, who it is for and the colors it will use. Every conversation reads that log, which is how the others know what the printer and its spools are being used for.",
    };
  return {
    error: `This conversation has more than one piece of work open (${current.map((w) => `#${w.id} "${w.title}"`).join(", ")}). Say which with work_id, or file a new entry if this is something else.`,
  };
}
