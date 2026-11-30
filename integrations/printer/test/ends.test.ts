import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import {
  CANCEL_CODES,
  causeOf,
  endNote,
  endReport,
  reached,
  restartReport,
  statusFor,
  trackRecord,
} from "../src/ends.ts";
import { loadErrorDb } from "../src/hms.ts";
import { type PrinterState, normalize } from "../src/report.ts";
import { PrinterRuntime } from "../src/runtime.ts";
import { type Job, PrinterStore } from "../src/store.ts";
import { describeWorklog } from "../src/worklog.ts";

/**
 * People run this printer too, and say nothing about it. They stop a print
 * at the printer; sometimes they start it again a minute later, sometimes
 * not; they print their own things without Edmund; they change spools. On
 * the first deployment every one of the eleven prints recorded as "failed"
 * was a person stopping it, and the printer named the reason 3 to 28 seconds
 * after it said FAILED. Each case here is one of those, played to a runtime
 * through the reports a printer sends.
 */

const db = loadErrorDb();
const CANCELLED = CANCEL_CODES[0]!;
const report = (gcode_state: string, task: string, more: Record<string, unknown> = {}) =>
  normalize({ command: "push_status", gcode_state, subtask_name: task, ...more });

describe("naming how a print ended", () => {
  const at = { percent: 12, layer: 14, totalLayers: 120 };
  const job = {
    id: 7,
    title: "Wreath ornament",
    requester: "Sam",
    attempts: 1,
  } as unknown as Job;

  test("the printer's cancel code is a person stopping it, or Edmund's own approved cancel", () => {
    const stopped = report("FAILED", "x", { print_error: CANCELLED });
    expect(causeOf(stopped, db, false)).toEqual({ how: "stopped", byEdmund: false });
    expect(causeOf(stopped, db, true)).toEqual({ how: "stopped", byEdmund: true });
    expect(causeOf(report("FAILED", "x", { print_error: CANCEL_CODES[1] }), db, false)).toEqual({
      how: "stopped",
      byEdmund: false,
    });
    // Before the printer has said anything, nothing is known.
    expect(causeOf(report("FAILED", "x"), db, false)).toBeNull();
    // Any other code is the printer's own fault, in Bambu's words.
    const fault = causeOf(report("FAILED", "x", { print_error: 0x07008003 }), db, false);
    expect(fault?.how).toBe("fault");
    expect(fault?.how === "fault" && fault.text).toContain("0700");
  });

  test("each ending has its status, and a stop by a person is never a failure", () => {
    expect(statusFor({ how: "finished" })).toBe("finished");
    expect(statusFor({ how: "stopped", byEdmund: false })).toBe("cancelled");
    expect(statusFor({ how: "stopped", byEdmund: true })).toBe("cancelled");
    expect(statusFor({ how: "fault", text: "x" })).toBe("failed");
    expect(statusFor({ how: "no_reason" })).toBe("failed");
    expect(statusFor({ how: "unseen", printerSays: "finished" })).toBe("finished");
    expect(statusFor({ how: "unseen", printerSays: "failed" })).toBe("failed");
    expect(statusFor({ how: "unseen", printerSays: "moved_on" })).toBe("ended");
  });

  test("the note kept on the job says who stopped it and how far it had got", () => {
    expect(endNote({ how: "stopped", byEdmund: false }, at, 15 * 60_000)).toBe(
      "Stopped at the printer by a person, at 12% (layer 14 of 120) 15 min in.",
    );
    expect(endNote({ how: "finished" }, at, 1)).toBe("");
    expect(endNote({ how: "stopped", byEdmund: true }, reached(null), null)).toBe(
      "Cancelled by Edmund on an approved cancel.",
    );
    expect(endNote({ how: "no_reason" }, at, null)).toContain("gave no reason");
  });

  const told = (end: Parameters<typeof endReport>[0]["end"]) =>
    endReport({
      job,
      end,
      at,
      ranMs: 15 * 60_000,
      now: report("FAILED", "x"),
      url: "https://print.example.com/print/t/",
      approver: "Alex",
      hasPhoto: true,
    });

  test("a print a person stopped is not reported as done, and Edmund is told not to restart it", () => {
    const text = told({ how: "stopped", byEdmund: false });
    expect(text).toContain('"Wreath ornament" was stopped at the printer at 12% (layer 14 of 120)');
    expect(text).toContain("A person there cancelled it; the printer reports no fault of its own.");
    expect(text).toContain("Do not start it again yourself.");
    expect(text).toContain("If someone starts it again at the printer you will be told");
    expect(text).not.toContain("it is done");
    expect(text).not.toContain("The print finished");
  });

  test("a finished print asks for a look at the photo and a line on how it came out", () => {
    const text = told({ how: "finished" });
    expect(text).toStartWith("[Printer] The print finished.");
    expect(text).toContain("Look at the photo against what you sliced");
    expect(text).toContain("print_job update outcome");
    expect(text).toContain("Tell Sam it is done");
  });

  test("a printer fault names the fault and sends Edmund to the approver, not to the cancel button", () => {
    const text = told({ how: "fault", text: "0700_8003: the filament ran out" });
    expect(text).toContain("The printer reports: 0700_8003: the filament ran out");
    expect(text).toContain("tell Alex");
    expect(text).toContain("Do not cancel, resume or start anything without a yes.");
  });

  test("an end nobody saw says so instead of guessing", () => {
    expect(told({ how: "unseen", printerSays: "moved_on" })).toContain("nobody saw how it ended");
    expect(told({ how: "unseen", printerSays: "moved_on" })).toContain("Ask Alex how it came out");
    expect(told({ how: "unseen", printerSays: "finished" })).toContain(
      "finished while Edmund was being restarted",
    );
  });

  test("a restart at the printer is told as a person's doing that needs no approval", () => {
    const text = restartReport({
      job: { ...job, attempts: 2 } as Job,
      before: "Stopped at the printer by a person, at 12%.",
      now: report("PREPARE", "x"),
      url: "",
      wakeUps: "the first layer",
    });
    expect(text).toContain("was started again at the printer by a person, not by you.");
    expect(text).toContain("Before that: Stopped at the printer by a person, at 12%.");
    expect(text).toContain("attempt 2");
    expect(text).toContain("needs no approval from anyone; do not ask for one");
  });

  test("the track record of a preset counts stops by a person apart from faults, and early stops apart from late", () => {
    const ran = (status: Job["status"], minutes: number, endPercent: number | null = null) => ({
      status,
      startedMs: 1_000_000,
      endedMs: 1_000_000 + minutes * 60_000,
      estimateS: 100 * 60,
      endPercent,
    });
    const jobs = [
      ran("finished", 100),
      ran("finished", 100),
      ran("cancelled", 3),
      ran("cancelled", 40, 2),
      ran("cancelled", 2, 60),
      ran("failed", 50),
      { ...ran("printing", 0), endedMs: null },
    ];
    expect(trackRecord(jobs, "0.20mm Standard @BBL P2S")).toBe(
      'With "0.20mm Standard @BBL P2S" on this printer: 2 of 6 prints finished; 3 were stopped at the printer by a person (2 in the first 5%, which is a first layer someone did not like); 1 stopped on a printer fault.',
    );
    // Too few to say anything.
    expect(trackRecord(jobs.slice(0, 2), "x")).toBeNull();
  });
});

describe("the record of what already happened", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-ends-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const HOUR = 3600_000;
  const add = (s: PrinterStore, title: string) =>
    s.createJob({
      title,
      requester: "Sam",
      requesterHandle: "",
      originSession: "s",
      originChat: "",
      file: "",
      source: "",
      plate: 1,
      plateType: "",
      needs: [],
      estimateS: 3600,
      weightG: 1,
      settings: {},
      preview: "",
    });

  // The first deployment's eleven "failed" prints, as they were on record.
  test("a failed job the printer called cancelled within a minute and a half is named a stop, once", () => {
    const s = new PrinterStore(dir);
    const t = Date.now() - 5 * HOUR;
    const stoppedId = add(s, "Stopped by a person").id;
    const lateId = add(s, "Cancel code long after").id;
    const faultId = add(s, "A real fault").id;
    for (const id of [stoppedId, lateId, faultId])
      s.updateJob(id, { status: "failed", startedMs: t - HOUR, endedMs: t });
    const fired = s.db.query("INSERT INTO events (ms, job_id, kind, detail) VALUES (?, ?, ?, ?)");
    const cancelText =
      "error #5: the printer reported: 0300_400C (motion controller): The task was canceled.";
    fired.run(t + 27_858, stoppedId, "watch_fired", cancelText);
    fired.run(t + 10 * 60_000, lateId, "watch_fired", cancelText);
    fired.run(t + 2_000, faultId, "watch_fired", "error #9: the printer reported: 0700_8003");
    s.db.exec("PRAGMA user_version = 1");
    s.close();

    const again = new PrinterStore(dir);
    expect(again.job(stoppedId)).toMatchObject({
      status: "cancelled",
      endNote: "Stopped at the printer by a person.",
    });
    expect(again.job(lateId)?.status).toBe("failed");
    expect(again.job(faultId)?.status).toBe("failed");
    // Once: a failure recorded after that is left as it was recorded.
    const later = add(again, "Failed afterwards").id;
    again.updateJob(later, { status: "failed", startedMs: t, endedMs: t + 1 });
    again.db
      .query("INSERT INTO events (ms, job_id, kind, detail) VALUES (?, ?, 'watch_fired', ?)")
      .run(t + 100, later, cancelText);
    again.close();
    const third = new PrinterStore(dir);
    expect(third.job(later)?.status).toBe("failed");
    third.close();
  });

  test("the job a person means when they start a print again: the newest that ended short, recently, under that name", () => {
    const s = new PrinterStore(dir);
    const t = Date.now();
    const make = (status: Job["status"], endedAgoMs: number, name = "Bulbs.3mf") => {
      const j = add(s, `Bulbs ${status} ${endedAgoMs}`);
      s.updateJob(j.id, {
        status,
        startedMs: t - endedAgoMs - HOUR,
        endedMs: t - endedAgoMs,
        remoteName: name,
      });
      return j.id;
    };
    const old = make("cancelled", 5 * HOUR);
    const newest = make("failed", HOUR);
    make("finished", 60_000);
    make("cancelled", 60_000, "Other.3mf");
    make("cancelled", 72 * HOUR);
    const since = t - 48 * HOUR;
    expect(s.jobStartedAgain("Bulbs.3mf", since)?.id).toBe(newest);
    expect(old).toBeLessThan(newest);
    // A finished print started again is another copy, not a retry: nothing is picked up.
    expect(s.jobStartedAgain("Nothing.3mf", since)).toBeNull();
    expect(s.jobStartedAgain("", since)).toBeNull();
    // By its title too: a start over the LAN names the task after the job.
    expect(s.jobStartedAgain(`Bulbs failed ${HOUR}`, since)?.id).toBe(newest);
    s.close();
  });

  test("an end that was seen and never told is found; one that was told is not", () => {
    const s = new PrinterStore(dir);
    const t = Date.now();
    const ended = (title: string, agoMs: number) => {
      const j = add(s, title);
      s.updateJob(j.id, { status: "cancelled", startedMs: t - agoMs - HOUR, endedMs: t - agoMs });
      return j.id;
    };
    const cutOff = ended("Cut off", 60_000);
    const told = ended("Told", 60_000);
    const longAgo = ended("Long ago", 9 * HOUR);
    const never = ended("From before ends were tracked", 60_000);
    for (const id of [cutOff, told, longAgo]) s.log("end_pending", "no_reason", id);
    s.log("end_reported", "stopped", told);
    const found = s.endsNotReported(t - 6 * HOUR).map((j) => j.id);
    expect(found).toContain(cutOff);
    expect(found).not.toContain(told);
    expect(found).not.toContain(longAgo);
    expect(found).not.toContain(never);
    // Printing again after a restart at the printer: the old end is not owed.
    s.updateJob(cutOff, { status: "printing" });
    expect(s.endsNotReported(t - 6 * HOUR).map((j) => j.id)).not.toContain(cutOff);
    s.close();
  });
});

describe("the runtime, fed the reports a printer sends", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-ends-"));
  let rt: PrinterRuntime;
  const fired: Array<{ session: string; text: string; images: string[] }> = [];
  const KAY = "imessage:dm:+15555550101";
  const MIN = 60_000;
  const HOUR = 60 * MIN;

  type Inside = {
    onState(st: PrinterState, prev: PrinterState | null): void;
    noteOutsidePrint(st: PrinterState): void;
    reportCutOffEnds(st: PrinterState): Promise<void>;
    evaluate(prev: PrinterState | null, cur: PrinterState): void;
    autoWatches(job: Job, session: string, st: PrinterState): string;
    lastState: PrinterState | null;
    trays: { fp: string; since: number };
    snapshot: () => Promise<never>;
    fetchTimelapse: () => Promise<void>;
  };
  const inside = () => rt as unknown as Inside;

  beforeAll(() => {
    const chat = join(dir, "chat.db");
    const c = new Database(chat);
    c.exec("PRAGMA journal_mode = WAL");
    c.exec(`CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, handle_id INTEGER, is_from_me INTEGER,
      date INTEGER, attributedBody BLOB, associated_message_guid TEXT, associated_message_type INTEGER);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT); CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);`);
    c.close();
    const config = {
      paths: { chat_db: chat, data_dir: dir },
      security: { operator_handles: ["+15555550100"] },
      alerts: { operator_handle: "" },
      owner: { name: "Alex Example" },
      shelf: { origin: "https://print.example.com" },
      claude: { model: "m", agent_model: "" },
      printer: { enabled: true, host: "127.0.0.1", access_code: "12345678", serial: "SERIAL" },
    } as unknown as Config;
    rt = new PrinterRuntime(
      config,
      {
        enabled: true,
        host: "127.0.0.1",
        access_code: "12345678",
        serial: "SERIAL",
        name: "the printer",
        approvers: [],
        approver_name: "",
        plate: "textured_pei",
        timelapse: true,
        slicer_path: "/nonexistent",
        page_origin: "",
        vision_model: "",
        approval_ttl_hours: 12,
        auto_progress: [25, 50, 75],
        first_layer_check: true,
        camera_fps: 1,
        send_via: "auto",
        bambu_connect_app: "/nonexistent/Bambu Connect.app",
      },
      dir,
      (session, text, opts) => fired.push({ session, text, images: opts?.attachImages ?? [] }),
    );
    // Not started: no listener, no camera, no timers. Reports are fed by hand.
    rt.waits.cause = 400;
    rt.waits.causePoll = 15;
    rt.waits.outsidePrint = 40;
    inside().snapshot = async () => {
      throw new Error("no camera in a test");
    };
    inside().fetchTimelapse = async () => {};
  });
  afterAll(async () => {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  let n = 0;
  /** A job of Kay's whose print is running under `name` since `agoMs`. */
  const printing = (agoMs = 15 * MIN) => {
    n += 1;
    const name = `Print_${n}.3mf`;
    const j = rt.store.createJob({
      title: `Print ${n}`,
      requester: "Kay",
      requesterHandle: "+15555550101",
      originSession: KAY,
      originChat: "",
      file: "",
      source: "",
      plate: 1,
      plateType: "",
      needs: [],
      estimateS: 2 * 3600,
      weightG: 20,
      settings: {},
      preview: "",
    });
    rt.store.updateJob(j.id, {
      status: "printing",
      startedMs: Date.now() - agoMs,
      remoteName: name,
    });
    return { id: j.id, name };
  };
  const job = (id: number) => rt.store.job(id)!;
  const events = (id: number) =>
    rt.store
      .events(id, 30)
      .map((e) => e.kind)
      .reverse();
  /** Send reports in order, each with the one before it as its predecessor. */
  const send = (...states: PrinterState[]) => {
    for (const st of states) {
      const prev = inside().lastState;
      rt.link.state = st;
      inside().onState(st, prev);
    }
  };
  const idle = () => send(report("IDLE", ""));
  const until = async (ok: () => boolean, ms = 2_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(5);
    return ok();
  };
  const quiet = (ms = 120) => Bun.sleep(ms);
  const running = (name: string, percent = 12) =>
    report("RUNNING", name, { mc_percent: percent, layer_num: 14, total_layer_num: 120 });
  const start = () => {
    fired.length = 0;
    idle();
  };

  test("finished: recorded, and told once, as finished", async () => {
    start();
    const p = printing();
    send(running(p.name, 99), report("FINISH", p.name));
    expect(await until(() => fired.length === 1)).toBe(true);
    await quiet(500);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ session: KAY });
    expect(fired[0]!.text).toStartWith("[Printer] The print finished.");
    expect(job(p.id)).toMatchObject({ status: "finished", endNote: "", endPercent: null });
    expect(events(p.id)).toEqual(["job_created", "print_ended", "end_pending", "end_reported"]);
  });

  test("stopped at the printer: the reason comes later, and the one message waits for it", async () => {
    start();
    const p = printing();
    send(running(p.name), report("FAILED", p.name));
    // Recorded as over at once, so a restart in the next minute finds it over.
    expect(job(p.id).status).toBe("failed");
    expect(job(p.id).endNote).toContain("gave no reason");
    expect(fired).toHaveLength(0);
    await quiet(60);
    expect(fired).toHaveLength(0);
    // The printer names the cause, as it does 3 to 28 seconds after the stop.
    rt.link.state = report("FAILED", p.name, { print_error: CANCELLED });
    expect(await until(() => fired.length === 1)).toBe(true);
    await quiet(500);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.text).toContain(`"Print ${n}" was stopped at the printer at 12%`);
    expect(fired[0]!.text).toContain("A person there cancelled it");
    expect(job(p.id)).toMatchObject({ status: "cancelled", endPercent: 12 });
    expect(job(p.id).endNote).toBe(
      "Stopped at the printer by a person, at 12% (layer 14 of 120) 15 min in.",
    );
  });

  test("a fault the printer names with the stop is a failure, in the printer's words", async () => {
    start();
    const p = printing();
    send(running(p.name, 43), report("FAILED", p.name, { print_error: 0x07008003 }));
    expect(await until(() => fired.length === 1)).toBe(true);
    expect(fired[0]!.text).toContain("stopped at 43%");
    expect(fired[0]!.text).toContain("The printer reports:");
    expect(job(p.id).status).toBe("failed");
    expect(job(p.id).endNote).toContain("0700");
  });

  test("Edmund's own approved cancel is not blamed on a person at the printer", async () => {
    start();
    const p = printing();
    (rt as unknown as { ownCancelMs: number }).ownCancelMs = Date.now();
    send(running(p.name, 30), report("FAILED", p.name, { print_error: CANCELLED }));
    expect(await until(() => fired.length === 1)).toBe(true);
    expect(fired[0]!.text).toContain("was cancelled, as approved");
    expect(fired[0]!.text).not.toContain("A person there");
    expect(job(p.id)).toMatchObject({ status: "cancelled" });
    expect(job(p.id).endNote).toStartWith("Cancelled by Edmund on an approved cancel");
    (rt as unknown as { ownCancelMs: number }).ownCancelMs = 0;
    // It is the cancel command going through that marks the stop as his own.
    const src = await Bun.file(join(import.meta.dir, "..", "src", "runtime.ts")).text();
    const control = src.slice(src.indexOf("async control("), src.indexOf("/* ── HTTP"));
    expect(control.indexOf("this.ownCancelMs = Date.now()")).toBeGreaterThan(
      control.indexOf('command: action === "cancel" ? "stop" : "resume"'),
    );
  });

  test("no reason given in the time allowed: a failure, and it says nothing was said", async () => {
    start();
    const p = printing();
    send(running(p.name), report("FAILED", p.name));
    expect(await until(() => fired.length === 1, 3_000)).toBe(true);
    expect(fired[0]!.text).toContain("the printer has given no reason since");
    expect(job(p.id).status).toBe("failed");
  });

  test("stopped and started again within the minute: picked up, told once, as a restart", async () => {
    start();
    const p = printing();
    send(running(p.name), report("FAILED", p.name));
    await quiet(40);
    send(report("PREPARE", p.name));
    expect(await until(() => fired.length === 1)).toBe(true);
    await quiet(600);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.text).toContain("was started again at the printer by a person, not by you.");
    expect(fired[0]!.text).toContain("It stopped at 12% a moment before");
    expect(job(p.id)).toMatchObject({ status: "printing", attempts: 2, endedMs: null });
    // It is followed again like any print: these are its wake-ups, on the new print.
    const kinds = rt.store
      .activeWatches(KAY)
      .filter((w) => w.jobId === p.id)
      .map((w) => w.kind)
      .sort();
    expect(kinds).toEqual(["error", "layer", "progress", "progress", "progress", "state"]);
    // And its second end is settled like its first.
    fired.length = 0;
    send(report("FINISH", p.name));
    expect(await until(() => fired.length === 1)).toBe(true);
    expect(fired[0]!.text).toContain("The print finished");
    expect(fired[0]!.text).toContain("attempt 2");
    expect(job(p.id).status).toBe("finished");
  });

  test("started again an hour later, with nobody having said anything: picked up the same way", async () => {
    start();
    const p = printing();
    rt.store.updateJob(p.id, {
      status: "cancelled",
      endedMs: Date.now() - HOUR,
      endNote: "Stopped at the printer by a person, at 3%.",
    });
    send(report("PREPARE", p.name));
    expect(await until(() => fired.length === 1)).toBe(true);
    expect(fired[0]!.text).toContain("Before that: Stopped at the printer by a person, at 3%.");
    expect(job(p.id)).toMatchObject({ status: "printing", attempts: 2 });
    rt.store.updateJob(p.id, { status: "finished" });
  });

  test("a print nobody asked Edmund for is written down, shown to every conversation, and wakes nobody", async () => {
    start();
    // Its name matches a job that ended short three days ago: too long ago to be a retry.
    const old = printing();
    rt.store.updateJob(old.id, { status: "cancelled", endedMs: Date.now() - 72 * HOUR });
    send(report("PREPARE", old.name), running(old.name, 5));
    expect(job(old.id).status).toBe("cancelled");
    // A false start of a few seconds is not a print.
    inside().noteOutsidePrint(running(old.name, 5));
    expect(rt.store.outsidePrints(0)).toHaveLength(0);
    await quiet(60);
    inside().noteOutsidePrint(running(old.name, 6));
    inside().noteOutsidePrint(running(old.name, 7));
    expect(rt.store.outsidePrints(0).map((e) => e.detail)).toEqual([
      `"${old.name}" was started by a person at the printer, not through Edmund`,
    ]);
    const log = describeWorklog({
      works: [],
      jobs: [],
      trays: [],
      now: Date.now(),
      session: KAY,
      changes: [],
      printer: running(old.name, 7),
      outside: rt.store.outsidePrints(0),
    });
    expect(log).toContain(`On the printer now: "${old.name}" (7%`);
    expect(log).toContain("which is not one of Edmund's jobs");
    send(report("FINISH", old.name));
    await quiet();
    expect(rt.store.outsidePrints(0)[0]!.detail).toBe(`"${old.name}" finished`);
    expect(fired).toHaveLength(0);
  });

  test("Edmund's own start is neither picked up nor written down as someone else's", async () => {
    start();
    const earlier = printing();
    rt.store.updateJob(earlier.id, { status: "cancelled", endedMs: Date.now() - MIN });
    const mine = printing();
    rt.store.updateJob(mine.id, { status: "starting", startedMs: null, remoteName: "" });
    const written = rt.store.outsidePrints(0, 50).length;
    // Bambu Connect names the task itself; here it happens to be the earlier job's name.
    send(report("PREPARE", earlier.name));
    await quiet(80);
    inside().noteOutsidePrint(report("PREPARE", earlier.name));
    expect(job(earlier.id).status).toBe("cancelled");
    expect(job(mine.id).status).toBe("printing");
    expect(rt.store.outsidePrints(0, 50)).toHaveLength(written);
    expect(fired).toHaveLength(0);
    rt.store.updateJob(mine.id, { status: "cancelled" });
  });

  test("an end nobody saw is closed from what the printer says now, and told late rather than never", async () => {
    start();
    const shown = printing(HOUR);
    const gone = printing(HOUR);
    const stoppedUnseen = printing(HOUR);
    const daysOld = printing(60 * HOUR);
    const justSent = printing(30_000);
    // The printer still shows the first as finished. The same tick then looks
    // for ends a restart cut off, and must not tell these a second time.
    rt.closeUnseenEnds(report("FINISH", shown.name));
    void inside().reportCutOffEnds(report("FINISH", shown.name));
    expect(await until(() => fired.length === 3)).toBe(true);
    await quiet();
    expect(fired).toHaveLength(3);
    expect(job(shown.id).status).toBe("finished");
    expect(job(gone.id).status).toBe("ended");
    expect(job(daysOld.id).status).toBe("ended");
    expect(job(justSent.id).status).toBe("printing");
    const texts = fired.map((f) => f.text).join("\n---\n");
    expect(texts).toContain(`"Print ${n - 4}" finished while Edmund was being restarted`);
    expect(texts).toContain(`"Print ${n - 3}" is over, and nobody saw how it ended`);
    // Found days late, the record is corrected and nobody is told old news.
    expect(texts).not.toContain(`"Print ${n - 1}"`);
    expect(events(daysOld.id)).not.toContain("end_pending");
    // The printer still shows the reason for one that was stopped while nobody watched.
    rt.store.updateJob(stoppedUnseen.id, { status: "printing" });
    fired.length = 0;
    (rt as unknown as { ending: Set<number> }).ending.delete(stoppedUnseen.id);
    rt.closeUnseenEnds(report("FAILED", stoppedUnseen.name, { print_error: CANCELLED }));
    expect(await until(() => fired.length === 1)).toBe(true);
    expect(fired[0]!.text).toContain("was stopped at the printer");
    expect(job(stoppedUnseen.id).status).toBe("cancelled");
    rt.store.updateJob(justSent.id, { status: "cancelled" });
  });

  test("an end seen just before a restart, and not yet told, is told by the runtime that starts next", async () => {
    start();
    const p = printing();
    rt.store.updateJob(p.id, { status: "failed", endedMs: Date.now() - 2 * MIN, endPercent: 8 });
    rt.store.log("end_pending", "no_reason", p.id);
    const told = printing();
    rt.store.updateJob(told.id, { status: "cancelled", endedMs: Date.now() - 2 * MIN });
    rt.store.log("end_pending", "no_reason", told.id);
    rt.store.log("end_reported", "stopped", told.id);
    // The printer still shows the stopped print and, by now, why.
    await inside().reportCutOffEnds(report("FAILED", p.name, { print_error: CANCELLED }));
    expect(fired).toHaveLength(1);
    expect(fired[0]!.text).toContain(`"Print ${n - 1}" was stopped at the printer at 8%`);
    expect(job(p.id).status).toBe("cancelled");
    await inside().reportCutOffEnds(report("IDLE", ""));
    expect(fired).toHaveLength(1);
  });

  test("the look at the first layer is set for a print at its start, and not for one picked up half way", () => {
    const p = printing();
    const layer = (st: PrinterState) => {
      inside().autoWatches(job(p.id), `s-${Math.random()}`, st);
      const set = rt.store
        .activeWatches()
        .filter((w) => w.jobId === p.id)
        .map((w) => w.kind);
      for (const w of rt.store.activeWatches().filter((x) => x.jobId === p.id))
        rt.store.removeWatch(w.id, w.sessionKey);
      return set.includes("layer");
    };
    expect(layer(report("PREPARE", p.name))).toBe(true);
    // Getting ready, the printer still reports where the print before it ended.
    expect(layer(report("PREPARE", p.name, { layer_num: 326, total_layer_num: 326 }))).toBe(true);
    const stale = inside().autoWatches(
      job(p.id),
      "s-stale",
      report("PREPARE", p.name, { mc_percent: 100, layer_num: 326, total_layer_num: 326 }),
    );
    expect(stale).toContain("progress at 25%, 50%, 75%");
    expect(layer(report("RUNNING", p.name, { layer_num: 1, total_layer_num: 120 }))).toBe(true);
    expect(layer(report("RUNNING", p.name, { layer_num: 40, total_layer_num: 120 }))).toBe(false);
    // Nor is it woken three times at once for marks it has already passed.
    const marks = inside().autoWatches(
      job(p.id),
      "s-marks",
      report("RUNNING", p.name, { mc_percent: 60, layer_num: 70, total_layer_num: 120 }),
    );
    expect(marks).toContain("progress at 75%");
    expect(marks).not.toContain("25%");
    expect(
      rt.store
        .activeWatches("s-marks")
        .filter((w) => w.kind === "progress")
        .map((w) => w.threshold),
    ).toEqual([75]);
    rt.store.updateJob(p.id, { status: "cancelled" });
  });

  test("a spool taken out and put back with the same settings is written down, and counts as a change", () => {
    const ams = (first: Record<string, unknown>) =>
      report("IDLE", "", {
        ams: {
          ams: [
            {
              id: "0",
              tray: [first, { id: "1", state: 10 }],
            },
          ],
        },
      });
    const white = { id: "0", state: 11, tray_type: "PLA", tray_color: "FFFFFFFF" };
    send(ams(white));
    inside().trays.since = 0;
    rt.noteAms(ams(white));
    const settledAt = inside().trays.since;
    const before = rt.store.amsChanges(0).length;
    send(ams({ id: "0", state: 10 }), ams(white));
    expect(inside().trays.since).toBeGreaterThan(settledAt);
    inside().trays.since = 0;
    rt.noteAms(ams(white));
    const changes = rt.store.amsChanges(0).map((c) => c.detail);
    expect(changes.length).toBe(before + 1);
    expect(changes[0]).toBe(
      "AMS 1 slot 1: taken out and put back, still set to white PLA (set by hand, so it may be a different spool)",
    );
    // Nothing touched, nothing written.
    rt.noteAms(ams(white));
    expect(rt.store.amsChanges(0).length).toBe(before + 1);
  });
});

describe("the chamber light, across photos taken seconds apart", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-light-"));
  let rt: PrinterRuntime;
  /** The light as it really is: what the commands so far have made it. */
  let lit = false;
  const commands: string[] = [];
  const frames: Array<{ lit: boolean; maxAgeMs: number }> = [];
  /** What the printer last reported, which trails the truth after a command. */
  const reportLight = (mode: "on" | "off") => {
    rt.link.state = normalize({
      command: "push_status",
      gcode_state: "IDLE",
      lights_report: [{ node: "chamber_light", mode }],
    });
  };

  beforeAll(() => {
    const chat = join(dir, "chat.db");
    const c = new Database(chat);
    c.exec("PRAGMA journal_mode = WAL");
    c.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT)");
    c.close();
    const config = {
      paths: { chat_db: chat, data_dir: dir },
      security: { operator_handles: ["+15555550100"] },
      alerts: { operator_handle: "" },
      owner: { name: "Alex Example" },
      shelf: { origin: "" },
      claude: { model: "m", agent_model: "" },
      printer: { enabled: true, host: "127.0.0.1", access_code: "12345678", serial: "SERIAL" },
    } as unknown as Config;
    rt = new PrinterRuntime(
      config,
      {
        enabled: true,
        host: "127.0.0.1",
        access_code: "12345678",
        serial: "SERIAL",
        name: "the printer",
        approvers: [],
        approver_name: "",
        plate: "textured_pei",
        timelapse: true,
        slicer_path: "/nonexistent",
        page_origin: "",
        vision_model: "",
        approval_ttl_hours: 12,
        auto_progress: [25, 50, 75],
        first_layer_check: true,
        camera_fps: 1,
        send_via: "auto",
        bambu_connect_app: "/nonexistent/Bambu Connect.app",
      },
      dir,
      () => {},
    );
    rt.waits.lightSettle = 30;
    rt.waits.lightHold = 120;
    rt.link.connected = true;
    (rt.link as unknown as { command: unknown }).command = async (
      _topic: string,
      body: { led_mode?: string },
    ) => {
      lit = body.led_mode === "on";
      commands.push(body.led_mode ?? "?");
      return { result: "success" };
    };
    (rt.camera as unknown as { frame: unknown }).frame = async (maxAgeMs: number) => {
      frames.push({ lit, maxAgeMs });
      return { jpeg: Buffer.from("jpeg"), ms: Date.now() + frames.length };
    };
  });
  afterAll(async () => {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  // At every start Edmund's own look is followed within seconds by the
  // independent plate check. At night the second photo was dark.
  test("the second photo is taken with the light still on, and the light goes off once, afterwards", async () => {
    reportLight("off");
    await rt.snapshot(join(dir, "own-look.jpg"));
    expect(commands).toEqual(["on"]);
    expect(frames.at(-1)).toEqual({ lit: true, maxAgeMs: 0 });
    // The printer's report has not caught up either way; the look that follows must not care.
    for (const stale of ["off", "on"] as const) {
      // Seconds later in life; here, long enough for a switch-off that did not wait to have happened.
      await Bun.sleep(40);
      reportLight(stale);
      await rt.snapshot(join(dir, `plate-check-${stale}.jpg`));
      expect(frames.at(-1)?.lit).toBe(true);
    }
    expect(commands).toEqual(["on"]);
    await Bun.sleep(200);
    expect(commands).toEqual(["on", "off"]);
    expect(lit).toBe(false);
  });

  test("a report still saying 'on' just after the light was switched off is not believed", async () => {
    // The state that used to give a dark photo: off in truth, "on" in the last report.
    reportLight("on");
    expect(lit).toBe(false);
    await rt.snapshot(join(dir, "after-off.jpg"));
    expect(frames.at(-1)).toEqual({ lit: true, maxAgeMs: 0 });
    expect(commands.slice(-1)).toEqual(["on"]);
    await Bun.sleep(200);
    expect(lit).toBe(false);
  });

  test("a light someone asked for by name is left on", async () => {
    commands.length = 0;
    await rt.setLight(true);
    reportLight("on");
    await rt.snapshot(join(dir, "left-on.jpg"));
    await Bun.sleep(200);
    expect(commands).toEqual(["on"]);
    expect(lit).toBe(true);
    await rt.setLight(false);
  });

  test("a light switched on for a photo is not left on when the daemon stops", async () => {
    commands.length = 0;
    await Bun.sleep(20);
    (rt as unknown as { lightSet: null }).lightSet = null;
    reportLight("off");
    await rt.snapshot(join(dir, "before-stop.jpg"));
    expect(lit).toBe(true);
    await rt.stop();
    expect(commands).toEqual(["on", "off"]);
    expect(lit).toBe(false);
  });
});
