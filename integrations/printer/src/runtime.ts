import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../../src/config/config.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { closedToBlocked, isBlocked } from "../../../src/sessions/blocked.ts";
import { isDmSession } from "../../../src/sessions/key.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { withAccessLog } from "../../../src/util/access-log.ts";
import { atomicWriteFileSync } from "../../../src/util/atomic-write.ts";
import { every } from "../../../src/util/every.ts";
import { log } from "../../../src/util/log.ts";
import { registerMount, unregisterMount } from "../../../src/web/mounts.ts";
import { attachWebTranscript } from "../../../src/webchat/transcript.ts";
import { type PrinterConfig, isConfigured } from "../config.ts";
import { type Decision, type SmsRecord, findDecision, isSmsChat, smsRecord } from "./approval.ts";
import { CameraHostProcess, writeLiveTokens } from "./camera-server.ts";
import { colorName } from "./color.ts";
import { BambuConnect, sameFilament, slotName } from "./connect.ts";
import { CtrlSession } from "./ctrl.ts";
import {
  CAUSE_WAIT_MS,
  type End,
  type Reached,
  causeOf,
  endNote,
  endReport,
  reached,
  restartReport,
  statusFor,
} from "./ends.ts";
import { type Plan, planFilaments, trayFingerprint } from "./filament.ts";
import {
  type PlateLook,
  checkControlGate,
  checkStartGate,
  plateConfirmation,
  selfApprover,
} from "./gate.ts";
import { type ErrorDb, loadErrorDb, refreshErrorDb } from "./hms.ts";
import { PrinterLink } from "./link.ts";
import { boundPrinterName } from "./makerworld.ts";
import { type PageStatus, renderPage } from "./page.ts";
import { lookAtPlate } from "./platecheck.ts";
import { type PrinterState, isActive, isIdle } from "./report.ts";
import {
  approverName,
  approvers,
  framesDir,
  jobDir,
  liveTokensPath,
  pageUrl,
  runtimeInfoPath,
  visionModel,
} from "./settings.ts";
import { safeName } from "./slicer.ts";
import { type Approval, type Job, OVER, PrinterStore, type Watch, printerDir } from "./store.ts";
import { bedCommandFor, bedLabelFor, printablePlate, slicedBedType } from "./threemf.ts";
import { allTrays, errorKeys, evaluateWatch, statusLine } from "./watches.ts";
import { type SlimTray, amsChanges, runs, slimTrays } from "./worklog.ts";

/**
 * The printer's side of the daemon.
 *
 * It holds the one MQTT conversation with the printer, the camera feed, and
 * the job store, and it is the only code that sends a print, a cancel or a
 * resume. Tools in a session's process reach it over a loopback API with a
 * secret; they can read anything and turn the light on, and for everything
 * that moves the printer they ask, and this side checks the whole gate again
 * before it acts. A guard checked only by the caller is not a guard.
 *
 * It also watches: for the approver's answer in chat.db, for the conditions
 * people asked to be woken for, and for the end of a print, when it takes
 * the photo and fetches the timelapse.
 */

export type FireEvent = (
  sessionKey: string,
  text: string,
  opts?: { attachImages?: string[] },
) => void;

const TRAY_SETTLE_MS = 20_000;
const LIVE_AFTER_END_MS = 10 * 60_000;
const FRAME_KEEP_MS = 24 * 3600_000;
/** How long the printer's report of the chamber light can trail a command to switch it. */
const LIGHT_REPORT_LAG_MS = 10_000;
/** A job that ended short this long ago is still the one a person means when they start its print again. */
const STARTED_AGAIN_WITHIN_MS = 48 * 3600_000;
/** A print nobody asked for is written down once it has run this long: shorter is a false start. */
const OUTSIDE_PRINT_AFTER_MS = 30_000;
/** An end whose report was cut off by a restart is still worth telling for this long. */
const END_REPORT_WITHIN_MS = 6 * 3600_000;

type StartResult = { ok: true; page: string; message: string } | { ok: false; problems: string[] };
type ControlResult = { ok: boolean; message: string; problems?: string[] };

export class PrinterRuntime {
  readonly store: PrinterStore;
  readonly link: PrinterLink;
  readonly camera: CameraHostProcess;
  readonly connect: BambuConnect;
  private chatDb: ChatDb;
  /** The text-message line's record, opened the first time an ask was made there. */
  private sms: SmsStore | null = null;
  private errorDb: ErrorDb;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private secret = randomBytes(24).toString("hex");
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private printKey = "";
  private lastState: PrinterState | null = null;
  private trays = { fp: "", since: 0 };
  /** The AMS as last written to the log; null until read back from the store. */
  private amsLogged: { fingerprint: string; trays: SlimTray[] } | null = null;
  private amsLoaded = false;
  private evaluating = false;
  private ending = new Set<number>();
  /** The print on the printer that nobody asked Edmund for, while one runs. */
  private outside: { key: string; task: string; sinceMs: number; logged: boolean } | null = null;
  /** Trays that went empty or were filled since the AMS was last written down. */
  private touched = new Set<number>();
  /** Jobs whose print just stopped short, until the printer says why. */
  private awaitingCause = new Map<number, { at: Reached; ranMs: number | null }>();
  /** When Edmund last sent an approved cancel: the stop that follows is his own. */
  private ownCancelMs = 0;
  private stopped = false;
  private endsChecked = false;
  /** How long things are waited for. Fields, so a test does not have to wait a minute. */
  readonly waits = {
    cause: CAUSE_WAIT_MS,
    causePoll: 1_000,
    outsidePrint: OUTSIDE_PRINT_AFTER_MS,
    /** After the chamber light comes on, before a frame shows it. */
    lightSettle: 1_500,
    /** A light switched on for a photo stays on this long, for the next photo. */
    lightHold: 20_000,
  };
  /** The chamber light as this runtime last set it: the printer's own report of it lags a command. */
  private lightSet: { on: boolean; at: number } | null = null;
  /** The pending switch-off of a light this runtime switched on for a photo. */
  private lightOff: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly config: Config,
    private readonly cfg: PrinterConfig,
    private readonly dataDir: string,
    private readonly fire: FireEvent,
  ) {
    this.store = new PrinterStore(dataDir);
    this.chatDb = new ChatDb(config.paths.chat_db);
    attachWebTranscript(this.chatDb, config, dataDir);
    this.errorDb = loadErrorDb(dataDir);
    this.link = new PrinterLink({
      host: cfg.host,
      accessCode: cfg.access_code,
      serial: cfg.serial,
      persistent: true,
      onState: (st, prev) => this.onState(st, prev),
      onLog: (m) => log.info("printer", m),
    });
    this.camera = new CameraHostProcess({
      script: join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "camera-host.ts"),
      env: {
        EDMUND_CAMERA_HOST: cfg.host,
        EDMUND_CAMERA_CODE: cfg.access_code,
        EDMUND_CAMERA_FPS: String(cfg.camera_fps),
        EDMUND_CAMERA_DIR: join(printerDir(dataDir), "live"),
        EDMUND_CAMERA_TOKENS: liveTokensPath(dataDir),
        EDMUND_CAMERA_SECRET: this.secret,
      },
      secret: this.secret,
      onPort: (port) => registerMount(this.dataDir, "/printcam/", port),
      log: (m) => log.warn("printer", m),
    });
    this.connect = new BambuConnect({
      app: cfg.bambu_connect_app,
      log: (m) => log.info("printer", m),
    });
    const saved = this.readPrintKey();
    if (saved) this.printKey = saved.key;
  }

  start(): void {
    this.link.start();
    this.camera.start();
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // A page request can wait on a still from a cold camera; Bun's default
      // of 10 s would drop it.
      idleTimeout: 30,
      fetch: withAccessLog(
        {
          name: "printer",
          closed: closedToBlocked(
            ({ pathname }) =>
              pathname.startsWith("/print/") &&
              this.store.jobByToken(pathname.split("/")[2] ?? "")?.originSession,
          ),
        },
        (req: Request) => this.handle(req),
      ),
    });
    const port = this.server.port ?? 0;
    mkdirSync(printerDir(this.dataDir), { recursive: true });
    atomicWriteFileSync(
      runtimeInfoPath(this.dataDir),
      JSON.stringify({ port, secret: this.secret, pid: process.pid, startedMs: Date.now() }),
    );
    registerMount(this.dataDir, "/print/", port);
    this.timers.push(every(5_000, "watch the printer", () => this.tick()));
    this.timers.push(every(3600_000, "remove old camera frames", () => this.sweepFrames()));
    this.timers.push(
      every(24 * 3600_000, "refresh printer error text", () => this.refreshErrors()),
    );
    void this.refreshErrors();
    log.info("printer", "runtime listening", { port });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    // A light switched on for a photo is not left on because the daemon stopped.
    if (this.lightOff) {
      clearTimeout(this.lightOff);
      this.lightOff = null;
      await Promise.race([this.setLight(false).catch(() => {}), Bun.sleep(1_500)]);
    }
    this.camera.stop();
    this.link.close();
    this.server?.stop(true);
    unregisterMount(this.dataDir, "/print/");
    unregisterMount(this.dataDir, "/printcam/");
    try {
      unlinkSync(runtimeInfoPath(this.dataDir));
    } catch {}
    this.store.close();
    this.chatDb.close();
    this.sms?.close();
    this.sms = null;
  }

  private async refreshErrors() {
    try {
      if (await refreshErrorDb(this.dataDir, this.cfg.serial))
        this.errorDb = loadErrorDb(this.dataDir);
    } catch (e) {
      log.warn("printer", "could not refresh error text", { err: (e as Error).message });
    }
  }

  /* ── state and watches ──────────────────────────────────────────────── */

  private printKeyPath() {
    return join(printerDir(this.dataDir), "current-print.json");
  }

  private readPrintKey(): {
    key: string;
    task: string;
    outside?: boolean;
    logged?: boolean;
  } | null {
    try {
      return JSON.parse(readFileSync(this.printKeyPath(), "utf8")) as {
        key: string;
        task: string;
        outside?: boolean;
        logged?: boolean;
      };
    } catch {
      return null;
    }
  }

  /** Kept on disk so a restart mid-print knows the print, whose it is, and whether it was written down. */
  private writePrintKey(task: string, outside: boolean, logged = false): void {
    try {
      writeFileSync(
        this.printKeyPath(),
        JSON.stringify({ key: this.printKey, task, outside, logged }),
      );
    } catch (e) {
      log.warn("printer", "could not save the current print", { err: (e as Error).message });
    }
  }

  private onState(st: PrinterState, prev: PrinterState | null) {
    const before = prev ?? this.lastState;
    this.lastState = st;
    // A print's identity: its name plus when it was first seen running. Kept
    // on disk so a daemon restart mid-print does not orphan its watches.
    if (isActive(st)) {
      const continuing =
        !!before && isActive(before) && before.taskName === st.taskName && !!this.printKey;
      if (!continuing) {
        const saved = this.readPrintKey();
        // First report after a restart, mid-print: the same print as before.
        const resumed = !before && saved?.task === st.taskName;
        this.printKey = resumed && saved ? saved.key : `${st.taskName}|${Date.now()}`;
        this.store.retireEarlierPrintWatches(this.printKey);
        try {
          this.identifyPrint(st, {
            renamed: !!before && isActive(before),
            wasOutside: resumed && saved?.outside === true,
            wasLogged: resumed && saved?.logged === true,
          });
        } catch (e) {
          log.warn("printer", "could not tell whose print began", { err: (e as Error).message });
        }
      }
    }
    const trays = allTrays(st);
    const fp = trayFingerprint(trays);
    if (fp !== this.trays.fp) {
      // The first look after a start is not a change, unless it differs from the last one written down.
      const first = this.trays.fp === "";
      this.trays = { fp, since: first ? this.amsUnchangedSince(fp) : Date.now() };
    }
    if (before) {
      const was = allTrays(before);
      for (const t of trays) {
        const old = was.find((x) => x.trayId === t.trayId);
        if (old && old.loaded !== t.loaded) this.touched.add(t.trayId);
      }
    }
    void this.followJob(st, before).catch((e) =>
      log.warn("printer", "following the print failed", { err: (e as Error).message }),
    );
    this.evaluate(before, st);
  }

  /** When the AMS last changed, as far as is on record, for a runtime that has just started. */
  private amsUnchangedSince(fingerprint: string): number {
    try {
      const last = this.store.lastAmsState();
      return last && last.fingerprint === fingerprint ? last.ms : Date.now();
    } catch {
      return Date.now();
    }
  }

  /**
   * A print has begun that this runtime was not already following. It is one
   * of three things. Edmund's own: he marks the job as starting before he
   * sends it, and one that was printing when he was restarted still goes by
   * its name. A job of his that ended short and that a person has started
   * again at the printer: it is picked up where it left off, with its
   * wake-ups, and its conversation is told. Or a person's own print, from
   * the printer's screen, Bambu Handy or Bambu Studio: it is nobody's job
   * here, it is written down so that every conversation can see why the
   * printer and its spools are taken, and nobody is woken about it.
   */
  identifyPrint(
    st: PrinterState,
    how: { renamed: boolean; wasOutside: boolean; wasLogged: boolean },
  ): void {
    const mine = this.store.startingJob() ?? this.store.printingJobs().find((j) => runs(j, st));
    if (mine) {
      this.outside = null;
      this.writePrintKey(st.taskName, false);
      return;
    }
    const again = this.store.jobStartedAgain(st.taskName, Date.now() - STARTED_AGAIN_WITHIN_MS);
    if (again) {
      this.outside = null;
      this.writePrintKey(st.taskName, false);
      this.pickUp(again, st);
      return;
    }
    // The same print under a name that arrived late, or the one that was running before a restart.
    const same = this.outside !== null && how.renamed;
    this.outside = {
      key: this.printKey,
      task: st.taskName,
      sinceMs: same ? this.outside!.sinceMs : Date.now(),
      logged: same ? this.outside!.logged : how.wasOutside && how.wasLogged,
    };
    this.writePrintKey(st.taskName, true, this.outside.logged);
  }

  /** A person started this job's print again at the printer: follow it as before, and say so. */
  private pickUp(job: Job, st: PrinterState): void {
    if (!this.store.transition(job.id, ["cancelled", "failed", "ended"], "printing")) return;
    const pending = this.awaitingCause.get(job.id);
    this.awaitingCause.delete(job.id);
    this.ending.delete(job.id);
    const before = pending
      ? `It stopped ${[pending.at.percent !== null ? `at ${pending.at.percent}%` : "", "a moment before"].filter(Boolean).join(" ")}, and was started again before the printer said why.`
      : job.endNote;
    this.store.updateJob(job.id, {
      startedMs: Date.now(),
      endedMs: null,
      endNote: "",
      endPercent: null,
      attempts: job.attempts + 1,
    });
    this.store.log(
      "print_restarted",
      `at the printer by a person, attempt ${job.attempts + 1}; before that: ${before || job.status}`,
      job.id,
    );
    // The earlier end is told with this start, not on its own.
    this.store.log("end_reported", "with the restart at the printer", job.id);
    if (job.workId !== null) this.store.touchWork(job.workId);
    const fresh = this.store.job(job.id) ?? job;
    const wakeUps = this.autoWatches(fresh, job.originSession, st);
    this.fire(
      job.originSession,
      restartReport({
        job: fresh,
        before,
        now: st,
        url: pageUrl(this.config, job.token),
        wakeUps,
      }),
    );
  }

  /** Write a person's own print down once it has run long enough to be one, and again when it ends. */
  private noteOutsidePrint(st: PrinterState): void {
    const o = this.outside;
    if (!o || o.logged || !isActive(st) || Date.now() - o.sinceMs < this.waits.outsidePrint) return;
    o.logged = true;
    this.writePrintKey(st.taskName || o.task, true, true);
    this.store.log(
      "outside_print_started",
      `"${st.taskName || o.task || "a print"}" was started by a person at the printer, not through Edmund`,
    );
  }

  private async tick() {
    const st = this.link.state;
    if (st) this.evaluate(st, st);
    if (st) this.closeUnseenEnds(st);
    if (st) this.noteAms(st);
    if (st) this.noteOutsidePrint(st);
    if (st && !this.endsChecked) {
      this.endsChecked = true;
      void this.reportCutOffEnds(st);
    }
    this.checkApprovals();
    this.publishLiveTokens();
  }

  /**
   * A job still marked printing that the printer is no longer running ended
   * while nobody was looking: an end is seen only as a step from one report
   * to the next, and a restart between the two loses the step. Left alone,
   * the job reads as printing for ever (one did, for two days) and the next
   * print to end is taken for it. So the job is closed from what the printer
   * says now, and its conversation is told, late rather than never: finished
   * or stopped when the printer still names it (with the reason, when it
   * still shows one), and over-and-unseen when the printer has moved on.
   */
  closeUnseenEnds(st: PrinterState): void {
    let printing: Job[];
    try {
      printing = this.store.printingJobs();
    } catch {
      return;
    }
    for (const job of printing) {
      if (job.startedMs === null || this.ending.has(job.id)) continue;
      const named = runs(job, st);
      if (named && isActive(st)) continue;
      // A print Edmund just sent can take a minute to show up under its name.
      if (!named && Date.now() - job.startedMs < 10 * 60_000) continue;
      const end: End = !named
        ? { how: "unseen", printerSays: "moved_on" }
        : st.gcodeState === "FINISH"
          ? { how: "unseen", printerSays: "finished" }
          : st.gcodeState === "FAILED"
            ? (causeOf(st, this.errorDb, false) ?? { how: "unseen", printerSays: "failed" })
            : { how: "unseen", printerSays: "moved_on" };
      if (!this.store.transition(job.id, ["printing"], statusFor(end))) continue;
      this.ending.add(job.id);
      const at = reached(null);
      this.store.updateJob(job.id, { endedMs: Date.now(), endNote: endNote(end, at, null) });
      this.store.log("print_ended", `${statusFor(end)} (its end was not seen)`, job.id);
      // Found within hours, the conversation is still waiting to hear. Found
      // days later it is news to nobody, and the record alone is corrected.
      if (Date.now() - job.startedMs > END_REPORT_WITHIN_MS + job.estimateS * 1000) continue;
      this.store.log("end_pending", end.how, job.id);
      void this.reportEnd(job.id, end, at, null).catch((e) =>
        log.warn("printer", "could not report a print's end", { err: (e as Error).message }),
      );
    }
  }

  /**
   * An end is told once the printer has said why, which can take a minute,
   * and a restart in that minute would leave the conversation never told.
   * So an end is marked pending when it is seen and reported when it is
   * told, and a runtime that starts finds what was left between the two.
   */
  private async reportCutOffEnds(st: PrinterState): Promise<void> {
    let left: Job[];
    try {
      left = this.store.endsNotReported(Date.now() - END_REPORT_WITHIN_MS);
    } catch {
      return;
    }
    for (const job of left) {
      // Seen by this runtime, which is telling it or about to: not cut off.
      if (this.ending.has(job.id)) continue;
      const cause =
        runs(job, st) && st.gcodeState === "FAILED" ? causeOf(st, this.errorDb, false) : null;
      const end: End =
        cause ??
        (job.status === "finished"
          ? { how: "finished" }
          : job.status === "cancelled"
            ? { how: "stopped", byEdmund: false }
            : job.status === "ended"
              ? { how: "unseen", printerSays: "moved_on" }
              : { how: "no_reason" });
      const at: Reached = { percent: job.endPercent, layer: null, totalLayers: null };
      const ranMs = job.startedMs && job.endedMs ? job.endedMs - job.startedMs : null;
      if (cause)
        this.store.updateJob(job.id, {
          status: statusFor(end),
          endNote: endNote(end, at, ranMs),
        });
      await this.reportEnd(job.id, end, at, ranMs).catch(() => {});
    }
  }

  /**
   * Write down what the AMS holds whenever it has changed and settled, with
   * each slot that changed in words. Nobody has to report a spool swap for
   * the work log to say when one happened; a change made while the daemon
   * was down is seen against the last state it recorded.
   */
  noteAms(st: PrinterState): void {
    if (Date.now() - this.trays.since < TRAY_SETTLE_MS) return;
    const trays = allTrays(st);
    const fingerprint = trayFingerprint(trays);
    try {
      if (!this.amsLoaded) {
        this.amsLogged = this.store.lastAmsState() as typeof this.amsLogged;
        this.amsLoaded = true;
      }
      if (this.amsLogged?.fingerprint === fingerprint && this.touched.size === 0) return;
      const now = slimTrays(trays);
      const changes = this.amsLogged ? amsChanges(this.amsLogged.trays, now) : [];
      // A slot that went empty and came back holding the same thing: the
      // settings match and the spool may not. Only an RFID tag says which spool it is.
      for (const t of trays) {
        if (!this.touched.has(t.trayId) || !t.loaded) continue;
        if (changes.some((c) => c.startsWith(`${t.label}:`))) continue;
        changes.push(
          `${t.label}: taken out and put back, still ${t.rfid ? "reading as" : "set to"} ${colorName(t.color)} ${t.type}${t.rfid ? "" : " (set by hand, so it may be a different spool)"}`,
        );
      }
      this.touched.clear();
      this.store.recordAms({ fingerprint, trays: now }, changes);
      this.amsLogged = { fingerprint, trays: now };
    } catch (e) {
      log.warn("printer", "could not record the AMS", { err: (e as Error).message });
    }
  }

  private liveTokensWritten = "";

  /** Tell the camera host which pages may show video: the ones that are live. */
  publishLiveTokens(): void {
    const live = this.store
      .jobs({ limit: 20 })
      .filter((j) => !["draft", "declined"].includes(j.status) && this.pageStatus(j).live)
      .filter((j) => !isBlocked(j.originSession));
    // Have the 3D view ready before anyone opens it.
    for (const j of live) this.ensureViewer(j);
    const tokens = live.map((j) => j.token);
    const key = tokens.join(",");
    if (key === this.liveTokensWritten) return;
    writeLiveTokens(liveTokensPath(this.dataDir), tokens);
    this.liveTokensWritten = key;
  }

  private evaluate(prev: PrinterState | null, cur: PrinterState) {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      const active = this.store.activeWatches();
      for (const w of active) {
        if (
          !w.printKey &&
          isActive(cur) &&
          (w.kind === "progress" || w.kind === "layer" || w.kind === "finish")
        ) {
          this.store.bindPrint(w.id, this.printKey);
          w.printKey = this.printKey;
        }
        const reason = evaluateWatch(w, prev, cur, {
          printKey: isActive(cur) || (prev && isActive(prev)) ? this.printKey : "",
          traysStable: Date.now() - this.trays.since >= TRAY_SETTLE_MS,
          db: this.errorDb,
        });
        // What an error watch last saw outlives a restart, so the first report
        // after one is not read as every standing error being new.
        if (w.kind === "error") {
          const seen = errorKeys(cur);
          if (seen !== w.baseline) this.store.setBaseline(w.id, seen);
        }
        if (!reason) continue;
        if (!this.store.markFired(w.id, Date.now())) continue;
        if (w.kind === "filament")
          this.store.setBaseline(
            w.id,
            trayFingerprint(allTrays(cur), w.slot === null ? undefined : [w.slot]),
          );
        void this.wake(w, reason, cur);
      }
    } catch (e) {
      log.warn("printer", "watch evaluation failed", { err: (e as Error).message });
    } finally {
      this.evaluating = false;
    }
  }

  private async wake(w: Watch, reason: string, st: PrinterState) {
    const job = w.jobId ? this.store.job(w.jobId) : null;
    const images: string[] = [];
    // The layer wake-up a start sets is the look at the first layer.
    const firstLayer = w.auto && w.kind === "layer";
    if (w.kind === "finish" || w.kind === "error" || firstLayer) {
      const shot = await this.snapshot(
        job
          ? join(
              jobDir(this.dataDir, job.id),
              w.kind === "finish"
                ? "final.jpg"
                : firstLayer
                  ? "first-layer.jpg"
                  : `error-${Date.now()}.jpg`,
            )
          : undefined,
      ).catch(() => null);
      if (shot) images.push(shot.path);
    }
    const lines = [
      firstLayer ? "[Printer] The first layer is down." : `[Printer] ${capitalize(reason)}.`,
      `Now: ${statusLine(st)}.`,
    ];
    if (job) {
      lines.push(
        `This is print job ${job.id}, "${job.title}"${job.requester ? `, for ${job.requester}` : ""}.`,
      );
      const url = pageUrl(this.config, job.token);
      if (url) lines.push(`Its page: ${url}`);
    }
    if (w.note) lines.push(`Your note when you set this: ${w.note}`);
    lines.push(
      firstLayer
        ? firstLayerGuidance(approverName(this.config), images.length > 0)
        : guidanceFor(w.kind, approverName(this.config), images.length > 0),
    );
    this.fire(w.sessionKey, lines.join("\n"), images.length ? { attachImages: images } : undefined);
    this.store.log("watch_fired", `${w.kind} #${w.id}: ${reason}`, w.jobId);
  }

  /* ── a job's print, from start to photo ─────────────────────────────── */

  private async followJob(st: PrinterState, prev: PrinterState | null) {
    const starting = this.store.startingJob();
    if (starting && isActive(st)) this.store.updateJob(starting.id, { status: "printing" });
    const ended =
      !!prev && isActive(prev) && (st.gcodeState === "FINISH" || st.gcodeState === "FAILED");
    if (!ended || !prev) return;
    // Whose print ended: the job that was running under the name the printer
    // had. While a start is underway the printer can report its last print's
    // FINISH once more, so a job can end only after its start saw it begin.
    const job =
      this.store
        .printingJobs()
        .filter((j) => j.startedMs !== null && runs(j, prev))
        .at(-1) ?? null;
    if (!job) {
      this.outsideEnded(st, prev);
      return;
    }
    if (this.ending.has(job.id)) return;
    this.ending.add(job.id);
    await this.settle(job, st, prev);
  }

  /** A person's own print is over: one line for the log, and nobody woken. */
  private outsideEnded(st: PrinterState, prev: PrinterState): void {
    const o = this.outside;
    this.outside = null;
    if (!o?.logged) return;
    this.store.log(
      "outside_print_ended",
      `"${prev.taskName || o.task || "a print"}" ${st.gcodeState === "FINISH" ? "finished" : "stopped short"}`,
    );
  }

  /**
   * A followed print has ended. Finished is finished. Stopped short is
   * recorded at once, so that a person starting it again in the next minute
   * finds a job that is over, and named properly once the printer says why:
   * a person stopped it, Edmund's own approved cancel did, the printer
   * faulted, or nothing was said. Its conversation is told once, after that.
   */
  private async settle(job: Job, st: PrinterState, last: PrinterState): Promise<void> {
    const at = reached(last);
    const endedMs = Date.now();
    const ranMs = job.startedMs ? endedMs - job.startedMs : null;
    const ownCancel = () => Date.now() - this.ownCancelMs < 3 * 60_000;
    this.store.endPrintWatches(this.printKey);
    let end: End =
      st.gcodeState === "FINISH"
        ? { how: "finished" }
        : (causeOf(st, this.errorDb, ownCancel()) ?? { how: "no_reason" });
    if (!this.store.transition(job.id, ["printing"], statusFor(end))) return;
    this.store.updateJob(job.id, {
      endedMs,
      endPercent: end.how === "finished" ? null : at.percent,
      endNote: endNote(end, at, ranMs),
    });
    this.store.log("print_ended", statusFor(end), job.id);
    this.store.log("end_pending", end.how, job.id);
    if (job.workId !== null) this.store.touchWork(job.workId);
    if (end.how === "no_reason") {
      this.awaitingCause.set(job.id, { at, ranMs });
      const until = Date.now() + this.waits.cause;
      while (!this.stopped && Date.now() < until) {
        await Bun.sleep(this.waits.causePoll);
        if (this.stopped) return;
        // Started again at the printer meanwhile: that start tells this end.
        if (!this.awaitingCause.has(job.id)) return;
        const now = this.link.state;
        const cause = now ? causeOf(now, this.errorDb, ownCancel()) : null;
        if (cause) {
          end = cause;
          break;
        }
        // Another print is running and no fault was ever named: a person
        // was at the printer, and a printer that had faulted would not start.
        if (now && isActive(now)) {
          end = { how: "stopped", byEdmund: false };
          break;
        }
      }
      this.awaitingCause.delete(job.id);
      const fresh = this.store.job(job.id);
      if (!fresh || fresh.endedMs !== endedMs || !OVER.includes(fresh.status)) return;
      this.store.updateJob(job.id, { status: statusFor(end), endNote: endNote(end, at, ranMs) });
      this.store.log("print_end_named", end.how, job.id);
    }
    await this.reportEnd(job.id, end, at, ranMs);
  }

  /** Tell the print's conversation how it ended, with a photo of what is on the plate. */
  private async reportEnd(
    jobId: number,
    end: End,
    at: Reached,
    ranMs: number | null,
  ): Promise<void> {
    const job = this.store.job(jobId);
    if (!job || this.stopped) return;
    const done = end.how === "finished" || (end.how === "unseen" && end.printerSays === "finished");
    // Nothing on the plate says anything about a print the printer has since moved on from.
    const worthAPhoto = !(end.how === "unseen" && end.printerSays === "moved_on");
    const dir = jobDir(this.dataDir, job.id);
    mkdirSync(dir, { recursive: true });
    const shot = worthAPhoto
      ? await this.snapshot(join(dir, done ? "final.jpg" : `stopped-${Date.now()}.jpg`)).catch(
          () => null,
        )
      : null;
    if (this.stopped) return;
    if (shot && done) this.store.updateJob(job.id, { finalPhoto: shot.path });
    this.fire(
      job.originSession,
      endReport({
        job: this.store.job(jobId) ?? job,
        end,
        at,
        ranMs,
        now: this.link.state,
        url: pageUrl(this.config, job.token),
        approver: approverName(this.config),
        hasPhoto: !!shot,
      }),
      shot ? { attachImages: [shot.path] } : undefined,
    );
    this.store.log("end_reported", end.how, job.id);
    if (job.startedMs !== null && end.how !== "unseen")
      void this.fetchTimelapse(job.id, job.startedMs);
  }

  /** The timelapse appears a minute or two after the print ends. */
  private async fetchTimelapse(jobId: number, startedMs: number) {
    for (let attempt = 0; attempt < 20; attempt++) {
      await Bun.sleep(30_000);
      try {
        const s = await CtrlSession.open({
          host: this.cfg.host,
          accessCode: this.cfg.access_code,
          expectCn: this.cfg.serial,
        });
        try {
          const files = await s.list("timelapse");
          const hit = files
            .filter((f) => f.time * 1000 >= startedMs - 60_000)
            .sort((a, b) => b.time - a.time)[0];
          if (!hit) continue;
          const data = await s.download(hit.path);
          const out = join(jobDir(this.dataDir, jobId), "timelapse.mp4");
          writeFileSync(out, data);
          this.store.updateJob(jobId, { timelapse: out });
          this.store.log("timelapse_saved", `${hit.name} (${data.length} bytes)`, jobId);
          return;
        } finally {
          s.close();
        }
      } catch (e) {
        log.warn("printer", "timelapse fetch failed", { err: (e as Error).message });
      }
    }
  }

  /** A frame with the chamber light on, saved to `path` (or the frames dir). */
  /**
   * Whether the chamber light is on. For a few seconds after this runtime
   * switches it, the printer still reports the old state, so its own last
   * command is believed first.
   */
  private lightIsOn(): boolean | null {
    if (this.lightSet && Date.now() - this.lightSet.at < LIGHT_REPORT_LAG_MS)
      return this.lightSet.on;
    const reported = this.link.state?.lights.chamber_light;
    return reported ? reported === "on" : null;
  }

  /**
   * A frame with the chamber light on, saved to `path` (or the frames dir).
   *
   * Two looks come seconds apart at every start: Edmund's own, then the
   * independent plate check. Each used to switch the light on, take its
   * frame and switch it off, reading the light's state from the printer's
   * report. The second look read "on" from a report that had not caught up
   * with the first one's switch-off, left the light alone, and photographed
   * a dark chamber: with no daylight that was a plate nobody could judge
   * (measured on two frames 3 s apart: brightness 116, then 21), which is
   * why 32 of 80 plate checks were unsure and the approver was sent a photo
   * to confirm 46 times. So a light switched on for a photo is held for the
   * next one and switched off once, later, and what this runtime did to the
   * light is believed over a report that may be stale.
   */
  async snapshot(path?: string): Promise<{ path: string; ms: number; jpeg: Buffer }> {
    // A light an earlier photo switched on is still on, and still ours to switch off.
    let ours = this.lightOff !== null;
    if (this.lightOff) {
      clearTimeout(this.lightOff);
      this.lightOff = null;
    }
    let maxAgeMs = 3_000;
    if (this.link.connected && !ours && this.lightIsOn() === false) {
      ours = await this.setLight(true).then(
        () => true,
        () => false,
      );
    }
    // Wait out the moment after any switch-on, ours or another look's, and take a frame from after it.
    const since = this.lightSet?.on ? Date.now() - this.lightSet.at : Number.POSITIVE_INFINITY;
    if (since < this.waits.lightSettle) {
      await Bun.sleep(this.waits.lightSettle - since);
      maxAgeMs = 0;
    }
    try {
      const f = await this.camera.frame(maxAgeMs);
      const out = path ?? join(framesDir(this.dataDir), `${f.ms}.jpg`);
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, f.jpeg);
      return { path: out, ms: f.ms, jpeg: f.jpeg };
    } finally {
      if (ours && !this.stopped) {
        if (this.lightOff) clearTimeout(this.lightOff);
        this.lightOff = setTimeout(() => {
          this.lightOff = null;
          void this.setLight(false).catch(() => {});
        }, this.waits.lightHold);
      }
    }
  }

  async setLight(on: boolean): Promise<void> {
    const r = await this.link.command("system", {
      command: "ledctrl",
      led_node: "chamber_light",
      led_mode: on ? "on" : "off",
      led_on_time: 500,
      led_off_time: 500,
      loop_times: 1,
      interval_time: 1000,
    });
    if (String(r.result).toLowerCase() !== "success")
      throw new Error(`light: ${String(r.reason || r.result)}`);
    this.lightSet = { on, at: Date.now() };
  }

  private sweepFrames() {
    const dir = framesDir(this.dataDir);
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      try {
        if (Date.now() - statSync(p).mtimeMs > FRAME_KEEP_MS) unlinkSync(p);
      } catch {
        // Gone already.
      }
    }
  }

  /* ── approvals ──────────────────────────────────────────────────────── */

  /** The handle allowed to approve this job itself, when an approver has let them. */
  private selfApproverOf(job: Job | null): string | null {
    return job ? selfApprover(job, (handle) => this.store.approvesOwnPrints(handle)) : null;
  }

  /**
   * Whose answer counts for an ask. The approvers', always. For a print, its
   * filament and its plate, also the person the job belongs to when they
   * approve their own prints. Cancel, resume and letting someone approve
   * their own prints stay with the approvers.
   */
  private deciders(a: Approval): string[] {
    const base = approvers(this.config);
    if (a.jobId === null || !["start", "plate", "filament"].includes(a.action)) return base;
    const self = this.selfApproverOf(this.store.job(a.jobId));
    return self && !base.includes(self) ? [...base, self] : base;
  }

  /** The record of a group text an ask went to. Null for Messages, and where the line is off. */
  private textLine(a: Approval): SmsRecord | null {
    if (!isSmsChat(a.chatGuid) || !this.config.sms?.enabled) return null;
    this.sms ??= new SmsStore(this.dataDir);
    return smsRecord(this.sms);
  }

  /** An ask's answer, read from the record of the chat it went to. */
  private decide(a: Approval): Decision | null {
    return findDecision(this.chatDb, a, this.deciders(a), {
      sms: this.textLine(a),
      names: this.config.identity?.names ?? [],
    });
  }

  private decisionFor(approvalId: number): Decision | null {
    const a = this.store.approval(approvalId);
    return a ? this.decide(a) : null;
  }

  /** Read each open ask's chat for its answer; record it and tell the conversation that asked. */
  checkApprovals(): void {
    let pending: ReturnType<PrinterStore["pendingApprovals"]>;
    try {
      pending = this.store.pendingApprovals();
    } catch {
      return;
    }
    for (const a of pending) {
      if (Date.now() - a.askedMs > this.cfg.approval_ttl_hours * 3600_000) {
        this.store.expire(a.id);
        continue;
      }
      let d: Decision | null;
      try {
        d = this.decide(a);
      } catch (e) {
        log.warn("printer", "approval check failed", { err: (e as Error).message });
        continue;
      }
      if (!d) continue;
      const status = d.verdict === "approve" ? "approved" : "declined";
      if (!this.store.decide(a.id, status, d.by, d.text, d.ms)) continue;
      if (a.action === "grant") {
        // The approver's yes is what turns it on; it was asked and answered in their own DM.
        const who = this.store.selfApproverByAsk(a.id);
        if (who && status === "approved")
          this.store.confirmSelfApprover(who.handle, d.by, a.id, d.ms);
        else if (who) this.store.revokeSelfApprover(who.handle);
        this.store.log(`approval_${status}`, `grant: "${d.text}"`, null);
        continue;
      }
      const job = a.jobId ? this.store.job(a.jobId) : null;
      if (job && a.action === "start") {
        this.store.transition(
          job.id,
          ["awaiting_approval"],
          status === "approved" ? "approved" : "declined",
        );
      }
      this.store.log(`approval_${status}`, `${a.action}: "${d.text}"`, a.jobId);
      // The approver's reply already wakes a DM it was sent in; anywhere else
      // (a group, or a different person's DM) the asking conversation is told.
      const sameDm = a.chatGuid && job?.originChat === a.chatGuid && isDmSession(a.sessionKey);
      if (!sameDm) {
        // The approver, unless the yes was the person's own, for a print of theirs.
        const who = approvers(this.config).includes(d.by)
          ? approverName(this.config)
          : job?.requester || "The person whose print it is";
        const what = job
          ? `print job ${job.id}, "${job.title}"`
          : `the ${a.action} of "${a.target}"`;
        if (a.action === "filament") {
          this.fire(
            a.sessionKey,
            status === "approved"
              ? `[Printer] The filament for ${what} is confirmed: "${d.text}". It stands for 30 minutes, and only while the AMS stays as it is.`
              : `[Printer] The filament for ${what} is not right: "${d.text}". Sort it out with them, then ask again.`,
          );
          continue;
        }
        if (a.action === "plate") {
          this.fire(
            a.sessionKey,
            status === "approved"
              ? `[Printer] ${who} confirmed from your photo that the plate is clear for ${what}: "${d.text}". Next: call print_start with job_id ${job?.id} and frame_id ${a.frameMs}. Their yes stands for 15 minutes.`
              : `[Printer] ${who} says the plate is not clear for ${what}: "${d.text}". Ask for it to be cleared, then take a new printer_camera frame and try print_start again.`,
          );
          continue;
        }
        const next =
          status !== "approved"
            ? `Tell ${job?.requester || "whoever asked"} kindly, and ask ${who} what to change if it is not clear.`
            : a.action === "start"
              ? `Next: take a printer_camera frame and look at the plate yourself, then call print_start with job_id ${job?.id} and that frame_id. print_start checks the colors and runs its own plate check.`
              : `Next: call print_control with action "${a.action}".`;
        this.fire(
          a.sessionKey,
          `[Printer] ${who} ${status === "approved" ? "said yes" : "said no"} to ${what}: "${d.text}". ${next}`,
        );
      }
    }
  }

  /* ── the gated actions ──────────────────────────────────────────────── */

  async startJob(jobId: number, session: string, frameId: number | null): Promise<StartResult> {
    const job = this.store.job(jobId);
    if (!job) return { ok: false, problems: [`No print job ${jobId}.`] };
    const approval = this.store.liveApproval(job.id, "start");
    const decision = approval ? this.decisionFor(approval.id) : null;
    const st = this.link.state;
    const trays = st ? allTrays(st) : [];
    const plan = planFilaments(job.needs, trays, job.prefer);
    const framePath = frameId ? join(framesDir(this.dataDir), `${frameId}.jpg`) : "";
    const ownLookMs = frameId && existsSync(framePath) ? frameId : null;
    const plateAsk = this.store.liveApproval(job.id, "plate");
    const plateConfirm = plateAsk
      ? { approval: plateAsk, decision: this.decisionFor(plateAsk.id) }
      : null;
    const self = this.selfApproverOf(job);
    const filamentAsk = self ? this.store.liveApproval(job.id, "filament") : null;
    const filamentConfirm = filamentAsk
      ? { approval: filamentAsk, decision: this.decisionFor(filamentAsk.id) }
      : null;
    const deciders = self ? [...approvers(this.config), self] : approvers(this.config);
    const base = {
      now: Date.now(),
      callerSession: session,
      job,
      approval,
      decision,
      approvers: approvers(this.config),
      ttlMs: this.cfg.approval_ttl_hours * 3600_000,
      state: st,
      stateAgeMs: st ? Date.now() - this.link.updatedMs : Number.POSITIVE_INFINITY,
      plan,
      ownLookMs,
      sendVia: this.cfg.send_via,
      connectReady: this.connect.available(),
      plateConfirm,
      selfApprover: self,
      filamentConfirm,
      amsChangedMs: this.trays.fp ? this.trays.since : null,
      slicedNozzle: slicedNozzleOf(job),
    };
    // Everything but the plate first; the independent look costs a model call.
    const pre = checkStartGate({
      ...base,
      plateLook: { verdict: "CLEAR", frameMs: Date.now(), note: "" },
    });
    if (!pre.ok) return { ok: false, problems: pre.problems };
    // The approver's yes to a photo of the plate is the plate check; otherwise an independent look.
    const confirmed =
      plateConfirmation({
        now: Date.now(),
        job,
        printYesMs: decision?.ms ?? null,
        plateConfirm,
        approvers: deciders,
      }).state === "valid";
    let look: PlateLook | null = null;
    if (confirmed) {
      this.store.log(
        "plate_check",
        `confirmed from a photo by ${plateConfirm?.decision?.by === self ? "the person whose print it is" : "the approver"}: "${plateConfirm?.decision?.text}"`,
        job.id,
      );
    } else {
      try {
        const shot = await this.snapshot();
        look = await lookAtPlate(shot.path, shot.ms, visionModel(this.config));
      } catch (e) {
        look = {
          verdict: "UNSURE",
          frameMs: Date.now(),
          note: `no camera picture: ${(e as Error).message}`,
        };
      }
      this.store.log("plate_check", `${look.verdict}: ${look.note}`, job.id);
    }
    const gate = checkStartGate({ ...base, now: Date.now(), plateLook: look });
    if (!gate.ok) return { ok: false, problems: gate.problems };

    // Win the job and spend the yes exactly once.
    if (approval && approval.status === "pending" && decision) {
      this.store.decide(approval.id, "approved", decision.by, decision.text, decision.ms);
    }
    if (!approval || !this.store.consume(approval.id)) {
      return { ok: false, problems: ["The approval was already used by another start."] };
    }
    if (!this.store.transition(job.id, ["approved", "awaiting_approval"], "starting")) {
      this.store.restore(approval.id);
      return { ok: false, problems: ["Another start of this job is already underway."] };
    }
    // A plate confirmation is good for this one start.
    const plateUsed = confirmed && plateAsk && plateConfirm?.decision ? plateAsk.id : null;
    if (plateUsed && plateConfirm?.decision) {
      const d = plateConfirm.decision;
      if (plateAsk?.status === "pending")
        this.store.decide(plateUsed, "approved", d.by, d.text, d.ms);
      this.store.consume(plateUsed);
    }
    // So is a filament confirmation, when the person approved their own print.
    const selfApproved = !!self && decision?.by === self;
    const filamentUsed =
      selfApproved && filamentAsk && filamentConfirm?.decision ? filamentAsk.id : null;
    if (filamentUsed && filamentConfirm?.decision) {
      const d = filamentConfirm.decision;
      if (filamentAsk?.status === "pending")
        this.store.decide(filamentUsed, "approved", d.by, d.text, d.ms);
      this.store.consume(filamentUsed);
      this.store.log(
        "filament_check",
        `confirmed by the person whose print it is: "${d.text}"`,
        job.id,
      );
    }
    if (selfApproved)
      this.store.log("self_approved", `the yes was their own: "${decision?.text}"`, job.id);
    const giveBack = (why: string): StartResult => {
      this.store.updateJob(job.id, { status: "approved" });
      this.store.restore(approval.id);
      if (plateUsed) this.store.restore(plateUsed);
      if (filamentUsed) this.store.restore(filamentUsed);
      this.store.log("start_failed", why, job.id);
      return { ok: false, problems: [why] };
    };

    const remoteName = `${safeName(job.title)}.gcode.3mf`;
    const bedStudio = job.plateType || slicedBedType(job.file, job.plate);
    const sent =
      gate.route === "bambu_connect"
        ? await this.sendThroughConnect(job, plan)
        : await this.sendOverLan(job, plan, remoteName, bedStudio);
    if (sent) return giveBack(sent);
    let started: PrinterState;
    try {
      // A Bambu Connect send goes through Bambu's cloud and the printer
      // downloads it, which takes longer than a LAN upload.
      const wait = gate.route === "bambu_connect" ? 240_000 : 90_000;
      // The LAN start names the task after the job. Bambu Connect names it
      // itself; the gate saw the printer idle just before, so the next print
      // to run is this one, under whatever name the printer reports.
      started = await this.link.waitFor(
        (s) => isActive(s) && (gate.route === "bambu_connect" || s.taskName === job.title),
        wait,
      );
    } catch {
      // The command was accepted; whether it is running is for the system of record to say.
      const now = this.link.state;
      return giveBack(
        `The printer took the print but has not started "${job.title}" yet (it is ${now?.stateLabel ?? "not reporting"}${now?.taskName ? `, task "${now.taskName}"` : ""}). Look at the printer before trying again.`,
      );
    }
    // onState saw the print begin and named it before waitFor returned.
    const taskName = gate.route === "bambu_connect" ? started.taskName : remoteName;
    // Nothing seen before this point can have ended this print.
    this.ending.delete(job.id);
    this.store.updateJob(job.id, {
      status: "printing",
      startedMs: Date.now(),
      endedMs: null,
      remoteName: taskName,
    });
    this.store.log(
      "print_started",
      `${taskName} on ${bedLabelFor(bedStudio)} via ${gate.route === "bambu_connect" ? "Bambu Connect" : "the LAN"}`,
      job.id,
    );
    const watches = this.autoWatches(job, session, started);
    const url = pageUrl(this.config, job.token);
    return {
      ok: true,
      page: url,
      message: [
        `Printing "${job.title}" now (${statusLine(started)}).`,
        `Filament: ${plan.assignments.map((a) => `${colorName(a.need.color)} ${a.need.type} from ${a.tray.label}`).join(", ")}.`,
        url
          ? `Live page for ${job.requester || "the person who asked"}: ${url}`
          : "No page origin is configured, so there is no live page link.",
        `Wake-ups set: ${watches}.`,
      ].join("\n"),
    };
  }

  /** Uploads to the printer and sends the start over the LAN (Developer Mode). An error, or null when it took it. */
  private async sendOverLan(
    job: Job,
    plan: Plan,
    remoteName: string,
    bedStudio: string,
  ): Promise<string | null> {
    try {
      const s = await CtrlSession.open({
        host: this.cfg.host,
        accessCode: this.cfg.access_code,
        expectCn: this.cfg.serial,
      });
      try {
        await s.upload(readFileSync(job.file), remoteName, "emmc");
      } finally {
        s.close();
      }
    } catch (e) {
      return `Could not send the file to the printer: ${(e as Error).message}`;
    }
    let reply: Record<string, unknown>;
    try {
      reply = await this.link.command(
        "print",
        {
          command: "project_file",
          param: `Metadata/plate_${job.plate}.gcode`,
          project_id: "0",
          profile_id: "0",
          task_id: "0",
          subtask_id: "0",
          subtask_name: job.title,
          file: remoteName,
          url: `brtc://emmc/${remoteName}`,
          md5: "from_sd_card",
          bed_type: bedCommandFor(bedStudio),
          bed_leveling: true,
          auto_bed_leveling: 2,
          flow_cali: true,
          extrude_cali_flag: 2,
          vibration_cali: true,
          nozzle_offset_cali: 2,
          layer_inspect: true,
          timelapse: this.cfg.timelapse,
          cfg: this.cfg.timelapse ? "4" : "0",
          use_ams: true,
          ams_mapping: plan.amsMapping,
          ams_mapping2: plan.amsMapping2,
        },
        { timeoutMs: 20_000 },
      );
    } catch (e) {
      return `The printer did not take the print command: ${(e as Error).message}`;
    }
    const result = String(reply.result ?? "").toLowerCase();
    if (result && result !== "success") {
      return `The printer refused the print (${String(reply.reason || reply.err_code || result)}).`;
    }
    return null;
  }

  /**
   * Sends through Bambu Connect, checking its send dialog against the
   * approved job first: this printer (by its name on the account, looked up
   * by serial), each filament from the slot the plan chose, the timelapse
   * setting. Anything off and nothing is sent.
   */
  private async sendThroughConnect(job: Job, plan: Plan): Promise<string | null> {
    let printer: string;
    try {
      printer = await boundPrinterName(this.dataDir, this.cfg.serial);
    } catch (e) {
      return `Could not confirm the printer's name on the Bambu account: ${(e as Error).message}`;
    }
    try {
      const out = await this.connect.send({
        file: job.file,
        name: safeName(job.title),
        plate: job.plate,
        printer,
        slots: plan.assignments.map((a) => slotName(a.tray)),
        alike: sameFilament(this.link.state ? allTrays(this.link.state) : []),
        timelapse: this.cfg.timelapse,
      });
      this.store.log("connect_send", `${out.ok ? "sent" : "not sent"}: ${out.seen}`, job.id);
      if (!out.ok) return `Bambu Connect was not sent the print: ${out.problems.join(" ")}`;
    } catch (e) {
      return `Bambu Connect could not send it: ${(e as Error).message}`;
    }
    return null;
  }

  /**
   * The wake-ups every followed print gets, for the conversation it belongs
   * to: a look at the first layer, progress, errors while it runs, and
   * pauses. Its end is not a watch: the runtime reports that itself, once,
   * with the reason (settle).
   */
  private autoWatches(job: Job, session: string, st: PrinterState): string {
    const set: string[] = [];
    // While a print is still getting ready the printer reports the layer and
    // percent of the print before it (the first start after this was written
    // came with layer 326 of the last job, and got no look at its first
    // layer). Only a print that is running says where it has got to.
    const begun = st.gcodeState === "RUNNING";
    // A print picked up part-way through (after a restart) is past its first layer.
    if (this.cfg.first_layer_check && (!begun || st.layer === null || st.layer < 2)) {
      this.store.addWatch({
        sessionKey: session,
        kind: "layer",
        threshold: 2,
        jobId: job.id,
        printKey: this.printKey,
        auto: true,
      });
      set.push("the first layer (with a photo)");
    }
    const long = job.estimateS >= 20 * 60;
    // Likewise only the marks still ahead of it.
    const ahead = this.cfg.auto_progress.filter(
      (p) => !begun || st.percent === null || st.percent < p,
    );
    if (long && ahead.length) {
      for (const p of ahead) {
        this.store.addWatch({
          sessionKey: session,
          kind: "progress",
          threshold: p,
          jobId: job.id,
          printKey: this.printKey,
          auto: true,
        });
      }
      set.push(`progress at ${ahead.join("%, ")}%`);
    }
    this.store.addWatch({
      sessionKey: session,
      kind: "error",
      jobId: job.id,
      printKey: this.printKey,
      repeat: true,
      auto: true,
    });
    this.store.addWatch({
      sessionKey: session,
      kind: "state",
      jobId: job.id,
      printKey: this.printKey,
      repeat: true,
      auto: true,
    });
    set.push("any error while it runs", "pauses", "the end, however it ends (with a photo)");
    return set.join(", ");
  }

  async control(
    action: "cancel" | "resume",
    session: string,
    jobId: number | null,
  ): Promise<ControlResult> {
    const st = this.link.state;
    const approval = this.store.liveApproval(jobId, action);
    const decision = approval ? this.decisionFor(approval.id) : null;
    const gate = checkControlGate({
      now: Date.now(),
      callerSession: session,
      approval,
      decision,
      approvers: approvers(this.config),
      ttlMs: this.cfg.approval_ttl_hours * 3600_000,
      action,
    });
    const problems = [...gate.problems];
    if (!st) problems.push("No status from the printer.");
    else if (action === "cancel" && !isActive(st))
      problems.push(`Nothing to cancel: the printer is ${st.stateLabel}.`);
    else if (action === "resume" && st.gcodeState !== "PAUSE")
      problems.push(`Nothing to resume: the printer is ${st.stateLabel}.`);
    if (st?.developerMode === false) {
      problems.push(
        `The printer is not in Developer Mode, so it will not take a ${action} from Edmund. Ask the approver to ${action} it from Bambu Handy or the printer's screen.`,
      );
    }
    if (approval?.target && st && approval.target !== st.taskName) {
      problems.push(
        `The yes was for "${approval.target}", but the printer is running "${st.taskName}".`,
      );
    }
    if (problems.length) return { ok: false, message: "Not done.", problems };
    if (approval && approval.status === "pending" && decision) {
      this.store.decide(approval.id, "approved", decision.by, decision.text, decision.ms);
    }
    if (!approval || !this.store.consume(approval.id))
      return { ok: false, message: "The approval was already used." };
    try {
      const r = await this.link.command(
        "print",
        { command: action === "cancel" ? "stop" : "resume", param: "" },
        { qos1: true },
      );
      if (String(r.result ?? "success").toLowerCase() !== "success") {
        this.store.restore(approval.id);
        return {
          ok: false,
          message: `The printer refused: ${String(r.reason || r.err_code || r.result)}`,
        };
      }
      // The stop the printer reports next is this one, not a person's.
      if (action === "cancel") this.ownCancelMs = Date.now();
    } catch (e) {
      this.store.restore(approval.id);
      return { ok: false, message: (e as Error).message };
    }
    const want =
      action === "cancel"
        ? (s: PrinterState) => isIdle(s)
        : (s: PrinterState) => s.gcodeState === "RUNNING";
    const after = await this.link.waitFor(want, 60_000).catch(() => this.link.state);
    this.store.log(`print_${action}`, `approved by "${decision?.text}"`, jobId);
    return {
      ok: !!after && want(after),
      message:
        after && want(after)
          ? `Done: the printer is ${after.stateLabel}.`
          : `Sent, but the printer still says ${after?.stateLabel ?? "nothing"}.`,
    };
  }

  /* ── HTTP: the private API and the public page ──────────────────────── */

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/print/")) return this.servePage(req, url);
    if (req.headers.get("authorization") !== `Bearer ${this.secret}`)
      return new Response("forbidden", { status: 403 });
    try {
      if (url.pathname === "/api/state") {
        return Response.json({
          connected: this.link.connected,
          lastError: this.link.lastError,
          updatedMs: this.link.updatedMs,
          state: this.link.state,
          printKey: this.printKey,
          modules: this.link.modules,
        });
      }
      if (url.pathname === "/api/frame") {
        const shot = await this.snapshot();
        return new Response(new Uint8Array(shot.jpeg), {
          headers: {
            "Content-Type": "image/jpeg",
            "X-Frame-Id": String(shot.ms),
            "X-Frame-Path": shot.path,
          },
        });
      }
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
      if (url.pathname === "/api/light") {
        // Asked for by name: it is no longer a photo's light to switch off.
        if (this.lightOff) clearTimeout(this.lightOff);
        this.lightOff = null;
        await this.setLight(body.on === true);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/start") {
        return Response.json(
          await this.startJob(
            Number(body.jobId),
            String(body.session ?? ""),
            body.frameId ? Number(body.frameId) : null,
          ),
        );
      }
      if (url.pathname === "/api/control") {
        const action =
          body.action === "resume" ? "resume" : body.action === "cancel" ? "cancel" : null;
        if (!action)
          return Response.json({
            ok: false,
            message: "Only cancel and resume exist. Edmund does not pause prints.",
          });
        return Response.json(
          await this.control(
            action,
            String(body.session ?? ""),
            body.jobId ? Number(body.jobId) : null,
          ),
        );
      }
      if (url.pathname === "/api/check-approvals") {
        this.checkApprovals();
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      return Response.json({ ok: false, error: (e as Error).message }, { status: 500 });
    }
  }

  pageStatus(job: Job): PageStatus {
    const st = this.link.state;
    const current =
      st && (job.status === "printing" || job.status === "starting") && runs(job, st) ? st : null;
    const phase: PageStatus["phase"] =
      job.status === "finished"
        ? "finished"
        : job.status === "failed" || job.status === "ended"
          ? "failed"
          : job.status === "cancelled"
            ? "cancelled"
            : current?.gcodeState === "PAUSE"
              ? "paused"
              : current?.gcodeState === "RUNNING"
                ? "printing"
                : current
                  ? "preparing"
                  : "waiting";
    const labels: Record<PageStatus["phase"], string> = {
      waiting: "Waiting to start",
      preparing: "Getting ready",
      printing: "Printing",
      paused: "Paused",
      finished: "Finished",
      failed: "Stopped",
      cancelled: "Cancelled",
    };
    const ended = job.endedMs ?? 0;
    const live =
      !!current ||
      (ended > 0 &&
        Date.now() - ended < LIVE_AFTER_END_MS &&
        st?.liveview === true &&
        phase !== "finished");
    return {
      title: job.title,
      requester: job.requester,
      printer: this.cfg.name,
      phase,
      phaseLabel: labels[phase],
      stage: current?.stageLabel && current.stageLabel !== "printing" ? current.stageLabel : "",
      percent: current?.percent ?? (phase === "finished" ? 100 : null),
      layer: current?.layer ?? null,
      totalLayers: current?.totalLayers ?? null,
      remainingMin: current?.remainingMin ?? null,
      etaMs: current?.remainingMin != null ? Date.now() + current.remainingMin * 60_000 : null,
      startedMs: job.startedMs,
      endedMs: job.endedMs,
      nozzle: { temp: current?.nozzle.temp ?? null, target: current?.nozzle.target ?? null },
      bed: { temp: current?.bed.temp ?? null, target: current?.bed.target ?? null },
      speed: current?.speedName ?? "",
      filaments: job.needs.map((n) => ({
        color: n.color,
        name: capitalize(colorName(n.color)),
        type: n.type,
        grams: n.grams,
      })),
      estimateS: job.estimateS,
      live: live && (st?.liveview ?? false),
      hasPreview: !!job.preview && existsSync(job.preview),
      hasFinalPhoto: !!job.finalPhoto && existsSync(job.finalPhoto),
      hasTimelapse: !!job.timelapse && existsSync(job.timelapse),
      updatedMs: this.link.updatedMs,
    };
  }

  private async servePage(req: Request, url: URL): Promise<Response> {
    const m = url.pathname.match(/^\/print\/([a-f0-9]{32})(\/(.*))?$/);
    if (!m) return new Response("Not found", { status: 404 });
    const job = this.store.jobByToken(m[1]!);
    if (!job || ["draft", "declined"].includes(job.status))
      return new Response("Not found", { status: 404 });
    if (m[2] === undefined) return Response.redirect(`${url.pathname}/`, 301);
    const name = m[3] ?? "";
    const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
    const status = this.pageStatus(job);
    if (name === "")
      return new Response(renderPage(status), {
        headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
      });
    if (name === "status.json") return Response.json(status, { headers });
    if (name === "frame.jpg") {
      if (!status.live) return new Response("Not live", { status: 404, headers });
      try {
        const f = await this.camera.frame(2_500, 12_000);
        return new Response(new Uint8Array(f.jpeg), {
          headers: { ...headers, "Content-Type": "image/jpeg" },
        });
      } catch {
        return new Response("No picture", { status: 503, headers });
      }
    }
    const files: Record<string, [string, string]> = {
      "plate.png": [job.preview, "image/png"],
      "final.jpg": [job.finalPhoto, "image/jpeg"],
      "timelapse.mp4": [job.timelapse, "video/mp4"],
    };
    if (name === "viewer.json" || name === "viewer.bin") return this.serveViewer(job, name);
    const f = files[name];
    if (!f || !f[0] || !existsSync(f[0]))
      return new Response("Not found", { status: 404, headers });
    return serveFile(req, f[0], f[1]);
  }

  private viewerBuilds = new Set<number>();

  /**
   * Start building a job's 3D view if it is not built or building. The work
   * runs in its own process (scripts/viewer-model.ts): parsing the model part
   * of a sliced file would otherwise hold this loop for the length of it.
   */
  ensureViewer(job: Job): "ready" | "building" | "none" {
    const dir = jobDir(this.dataDir, job.id);
    if (existsSync(join(dir, "viewer.json"))) return "ready";
    if (!job.file || !existsSync(job.file)) return "none";
    if (this.viewerBuilds.has(job.id)) return "building";
    mkdirSync(dir, { recursive: true });
    this.viewerBuilds.add(job.id);
    const script = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "scripts",
      "viewer-model.ts",
    );
    const proc = Bun.spawn([process.execPath, script, job.file, String(job.plate || 1), dir], {
      stdout: "ignore",
      stderr: "pipe",
    });
    void proc.exited.then(async (code) => {
      this.viewerBuilds.delete(job.id);
      if (code) {
        const err = (await new Response(proc.stderr).text()).slice(-300);
        log.warn("printer", "3D view build failed", { job: job.id, code, err });
      }
    });
    return "building";
  }

  private serveViewer(job: Job, name: "viewer.json" | "viewer.bin"): Response {
    const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
    const state = this.ensureViewer(job);
    if (state === "none")
      return Response.json({ error: "no model for this print" }, { status: 404, headers: noStore });
    if (state === "building")
      return Response.json({ pending: true }, { status: 202, headers: noStore });
    const path = join(jobDir(this.dataDir, job.id), name);
    if (!existsSync(path))
      return Response.json({ pending: true }, { status: 202, headers: noStore });
    if (name === "viewer.json")
      return new Response(Bun.file(path), {
        headers: { ...noStore, "Content-Type": "application/json" },
      });
    return new Response(Bun.file(path), {
      headers: {
        "Content-Type": "application/octet-stream",
        // Stored compressed; the browser undoes it.
        "Content-Encoding": "gzip",
        "Cache-Control": "private, max-age=3600",
        "X-Robots-Tag": "noindex",
      },
    });
  }
}

/** Byte ranges matter: iPhone Safari will not play a video from a server that ignores them. */
function serveFile(req: Request, path: string, type: string): Response {
  const file = Bun.file(path);
  const size = file.size;
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=60",
    "X-Robots-Tag": "noindex",
  };
  const range = req.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    const start = Math.max(0, range[1] ? Number(range[1]) : size - Number(range[2]));
    const end = Math.min(size - 1, range[1] && range[2] ? Number(range[2]) : size - 1);
    if (start > end)
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  return new Response(file, { headers: { ...headers, "Content-Length": String(size) } });
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** The nozzle a job's file was sliced for, read from the file; empty when it cannot be read. */
function slicedNozzleOf(job: Job): string {
  try {
    return printablePlate(job.file)?.nozzle ?? "";
  } catch {
    return "";
  }
}

/** What Edmund does with the look at the first layer that every followed print gets. */
function firstLayerGuidance(approver: string, hasPhoto: boolean): string {
  return hasPhoto
    ? `Look at the photo. The whole first layer of every part should be there, flat and stuck down: no bare patches, no lifted or curled edges, no strings dragged across, nothing pushed out of place. The camera sits in a corner and cannot show fine detail, so judge only what is plain to see. If something is plainly wrong, tell ${approver} now, send the photo and say what you see: stopping a print is theirs to do at the printer. If it looks right, or you cannot tell, say nothing.`
    : "No photo could be taken, so there is nothing to judge. Say nothing.";
}

/** What Edmund should do with each kind of wake-up. */
function guidanceFor(kind: Watch["kind"], approver: string, hasPhoto: boolean): string {
  switch (kind) {
    case "finish":
      return `This is the print you asked to be told about, which may be someone else's or one a person started at the printer. If it stopped before finishing, say that, not that it is done.${hasPhoto ? " The photo is attached." : ""} Ask ${approver} before anything is taken off the plate if it is not yours.`;
    case "progress":
      return "Send a short progress note only if it is useful to them (a long print, or they asked); otherwise stay quiet.";
    case "layer":
      return "Do what you meant to do at this layer.";
    case "error":
      return `Look at the photo, read the error with printer_status, and if it needs hands at the printer tell ${approver}. Do not cancel or resume without their yes.`;
    case "state":
      return `If it paused on its own (filament out, an error), find out why with printer_status and tell ${approver}; Edmund never pauses a print, and resumes only with their yes.`;
    case "filament":
      return "Check whether the new filament is what the job needs (print_job plan), then carry on: if it is right, ask for the go-ahead to print.";
  }
  return "";
}

/** The integration's runtime factory, for index.ts. */
export function startRuntime(
  config: Config,
  cfg: PrinterConfig,
  dataDir: string,
  fire: FireEvent,
): PrinterRuntime | null {
  if (!isConfigured(cfg)) return null;
  const rt = new PrinterRuntime(config, cfg, dataDir, fire);
  rt.start();
  return rt;
}

export function copyIntoJobDir(dataDir: string, jobId: number, src: string, name?: string): string {
  if (!src || !existsSync(src)) return "";
  const dir = jobDir(dataDir, jobId);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, name ?? basename(src));
  copyFileSync(src, dest);
  return dest;
}
