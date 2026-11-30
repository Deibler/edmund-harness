import { colorName } from "./color.ts";
import { trayFingerprint } from "./filament.ts";
import {
  type DecodedError,
  type ErrorDb,
  decodeDeviceError,
  decodeHms,
  describeError,
} from "./hms.ts";
import { type PrinterState, isActive } from "./report.ts";
import type { Watch } from "./store.ts";

/**
 * When a watch fires. Pure over (watch, previous state, current state) so
 * every kind can be tested without a printer.
 *
 * Progress and layer watches belong to one print (`printKey`); a watch set
 * while nothing is printing binds to the next print that starts, and never
 * carries over to the one after. A finish watch fires on the edge into
 * FINISH or FAILED, not on a printer that is merely sitting finished. State
 * and error watches tied to a print (the ones every start sets) speak only
 * for that print, its own end included; unbound ones cover every print. A
 * filament watch waits for the AMS to settle, because a spool swap reads
 * as several changes while the RFID and colour are read.
 *
 * An error watch fires on an error that was not there at the last look. The
 * last look is the previous report, and after a restart there is none: every
 * error still standing then read as new, so each restart of the daemon during
 * a print woke that print's conversation about an error it had been told of
 * (three restarts in one morning, three wake-ups). So the watch remembers
 * what it last saw (`baseline`, kept current by the runtime), and the first
 * look after a restart compares with that.
 *
 * The watches a start sets for its own print (`auto`) leave the end of that
 * print alone. The runtime reports the end of a print it follows itself,
 * once, after the printer has said why it ended (ends.ts); the three watches
 * that used to fire on a stop said three different things, one of them that
 * the print was done. So an automatic state watch speaks only of pauses and
 * resumes, an automatic error watch only while the print is running, and an
 * automatic finish watch (older starts still have one) never.
 */

export type EvalContext = {
  /** Identity of the print underway now, "" when none. */
  printKey: string;
  /** True once the current tray fingerprint has held long enough to count. */
  traysStable: boolean;
  db: ErrorDb;
};

const ENDED = ["FINISH", "FAILED"];

export function evaluateWatch(
  w: Watch,
  prev: PrinterState | null,
  cur: PrinterState,
  ctx: EvalContext,
): string | null {
  const samePrint = !w.printKey || w.printKey === ctx.printKey;
  // A watch tied to an earlier print must not speak for this one.
  if ((w.kind === "state" || w.kind === "error") && !samePrint) return null;
  switch (w.kind) {
    case "progress":
      if (!isActive(cur) || !samePrint || w.threshold === null || cur.percent === null) return null;
      return cur.percent >= w.threshold ? `the print reached ${cur.percent}%` : null;
    case "layer":
      // A print that is getting ready still shows the last print's layer count.
      if (cur.gcodeState !== "RUNNING") return null;
      if (!isActive(cur) || !samePrint || w.threshold === null || cur.layer === null) return null;
      return cur.layer >= w.threshold
        ? `the print reached layer ${cur.layer} of ${cur.totalLayers ?? "?"}`
        : null;
    case "finish":
      if (w.auto) return null;
      if (!prev || !isActive(prev) || !ENDED.includes(cur.gcodeState)) return null;
      if (w.printKey && w.printKey !== ctx.printKey) return null;
      return cur.gcodeState === "FINISH"
        ? "the print finished"
        : "the print stopped before finishing";
    case "state":
      if (!prev || prev.gcodeState === cur.gcodeState) return null;
      if (w.auto && prev.gcodeState !== "PAUSE" && cur.gcodeState !== "PAUSE") return null;
      return `the printer went from ${prev.stateLabel} to ${cur.stateLabel}`;
    case "error": {
      if (w.auto && !isActive(cur)) return null;
      const fresh = newErrors(prev ? errorKeys(prev) : w.baseline, cur, ctx.db);
      return fresh.length ? `the printer reported: ${fresh.map(describeError).join("; ")}` : null;
    }
    case "filament": {
      if (!ctx.traysStable) return null;
      const ids = w.slot === null ? undefined : [w.slot];
      const now = trayFingerprint(allTrays(cur), ids);
      if (!w.baseline || w.baseline === now) return null;
      return `the filament changed: ${describeTrays(cur, ids)}`;
    }
  }
  return null;
}

export function allTrays(st: PrinterState) {
  return st.ams.external ? [...st.ams.trays, st.ams.external] : st.ams.trays;
}

export function describeTrays(st: PrinterState, ids?: number[]): string {
  const trays = allTrays(st).filter((t) => !ids || ids.includes(t.trayId));
  return trays
    .map((t) =>
      t.loaded ? `${t.label} ${colorName(t.color)} ${t.type} (${t.color})` : `${t.label} empty`,
    )
    .join(", ");
}

const hmsKey = (h: { attr: number; code: number }) => `${h.attr}:${h.code}`;
const printErrorKey = (code: number) => `e:${code}`;

/** The errors standing on the printer, as an error watch remembers them between looks. */
export function errorKeys(st: PrinterState): string {
  return [...st.hms.map(hmsKey), ...(st.printError ? [printErrorKey(st.printError)] : [])]
    .sort()
    .join("|");
}

/** HMS entries and print errors in `cur` that were not among those seen at the last look. */
function newErrors(seenBefore: string, cur: PrinterState, db: ErrorDb): DecodedError[] {
  const had = new Set(seenBefore.split("|").filter(Boolean));
  const out = cur.hms.filter((h) => !had.has(hmsKey(h))).map((h) => decodeHms(h, db));
  if (cur.printError && !had.has(printErrorKey(cur.printError))) {
    const e = decodeDeviceError(cur.printError, db);
    if (e) out.push(e);
  }
  return out;
}

/** One line on where the print stands, for wake-ups and replies. */
export function statusLine(st: PrinterState): string {
  const parts = [`${st.taskName ? `"${st.taskName}" ` : ""}${st.stateLabel}`];
  if (isActive(st) && st.percent !== null) parts.push(`${st.percent}%`);
  if (isActive(st) && st.layer !== null && st.totalLayers)
    parts.push(`layer ${st.layer}/${st.totalLayers}`);
  if (isActive(st) && st.remainingMin !== null)
    parts.push(`${formatMinutes(st.remainingMin)} left`);
  if (st.stageLabel && st.stageLabel !== "printing") parts.push(st.stageLabel);
  return parts.join(", ");
}

export function formatMinutes(min: number): string {
  if (min < 60) return `${Math.max(0, Math.round(min))} min`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}
