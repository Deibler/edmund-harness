import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tray } from "../src/report.ts";
import { type Job, PrinterStore, type Work } from "../src/store.ts";
import {
  LAPSE_MS,
  amsChanges,
  describeWorklog,
  slimTrays,
  trayHolding,
  workFilaments,
  workFor,
  workPhase,
} from "../src/worklog.ts";

/**
 * The shared work log. The case it was built for is here as a test: one
 * conversation had the AMS loaded in green, blue, red and grey for a set of
 * ornaments while another planned a part in white, and neither could say why
 * the spools had changed.
 */

const now = 1_800_000_000_000;
const HOUR = 3600_000;
const A = "imessage:dm:+15555550101";
const B = "imessage:dm:+15555550102";

const tray = (slot: number, color: string, type = "PLA"): Tray =>
  ({
    unit: 0,
    slot,
    trayId: slot,
    label: `AMS 1 slot ${slot + 1}`,
    loaded: color !== "",
    type: color ? type : "",
    color,
    colors: [],
    infoIdx: "GFL99",
    subBrand: "",
    rfid: false,
    remainPct: null,
    nozzleTempMin: null,
    nozzleTempMax: null,
  }) as unknown as Tray;

const GREEN = "#0ACC38";
const BLUE = "#2850E0";
const RED = "#F72323";
const GREY = "#898989";
const WHITE = "#FFFFFF";
const loaded = [tray(0, GREEN), tray(1, BLUE), tray(2, RED), tray(3, GREY)];

const work = (id: number, session: string, over: Partial<Work> = {}): Work => ({
  id,
  sessionKey: session,
  title: `work ${id}`,
  who: "Sam",
  summary: "",
  filaments: [],
  closedMs: null,
  closeNote: "",
  createdMs: now - HOUR,
  touchedMs: now - HOUR,
  ...over,
});

const job = (id: number, workId: number, status: Job["status"], colors: string[] = []): Job =>
  ({
    id,
    workId,
    status,
    title: `job ${id}`,
    updatedMs: now - HOUR,
    needs: colors.map((color, i) => ({ index: i + 1, type: "PLA", color, grams: 5 })),
  }) as unknown as Job;

describe("where a piece of work stands, from its jobs alone", () => {
  const w = work(1, A);
  const cases: Array<[string, Job[], Partial<Work>, string]> = [
    ["filed, nothing sliced", [], {}, "planned"],
    ["sliced, nobody asked", [job(1, 1, "draft")], {}, "waiting"],
    ["one plate printing, two to go", [job(1, 1, "printing"), job(2, 1, "draft")], {}, "printing"],
    ["one plate done, one to go", [job(1, 1, "finished"), job(2, 1, "approved")], {}, "waiting"],
    ["every plate printed", [job(1, 1, "finished"), job(2, 1, "finished")], {}, "done"],
    ["printed, with one that failed", [job(1, 1, "failed"), job(2, 1, "finished")], {}, "done"],
    ["ended while nobody was watching", [job(1, 1, "ended")], {}, "done"],
    ["declined, and still wanted", [job(1, 1, "declined")], {}, "waiting"],
    ["given up by its conversation", [job(1, 1, "draft")], { closedMs: now }, "dropped"],
  ];
  for (const [name, jobs, over, phase] of cases) {
    test(name, () => {
      expect(workPhase({ ...w, ...over }, jobs, now)).toBe(phase as never);
    });
  }

  test("work nobody touches lapses on its own, and work that is printing never does", () => {
    const old = { ...w, touchedMs: now - LAPSE_MS - 1 };
    const stale = (status: Job["status"]) => ({
      ...job(1, 1, status),
      updatedMs: now - LAPSE_MS - 1,
    });
    expect(workPhase(old, [], now)).toBe("lapsed");
    expect(workPhase(old, [stale("draft")], now)).toBe("lapsed");
    expect(workPhase(old, [stale("printing")], now)).toBe("printing");
    // A job that moved recently keeps its entry alive without anyone touching the entry.
    expect(workPhase(old, [job(1, 1, "draft")], now)).toBe("waiting");
  });
});

describe("the colors of a piece of work", () => {
  test("are the ones filed until something is sliced, then the sliced files'", () => {
    const w = work(1, A, { filaments: [{ type: "PLA", color: WHITE }] });
    expect(workFilaments(w, [])).toEqual([{ type: "PLA", color: WHITE }]);
    // The file says green and grey; what the conversation guessed no longer counts.
    expect(workFilaments(w, [job(1, 1, "draft", [GREEN, GREY])])).toEqual([
      { type: "PLA", color: GREEN },
      { type: "PLA", color: GREY },
    ]);
  });

  test("are what is still to print, each once", () => {
    const jobs = [
      job(1, 1, "finished", [GREEN, GREY]),
      job(2, 1, "draft", [BLUE, GREY]),
      job(3, 1, "draft", [RED, GREY]),
    ];
    expect(workFilaments(work(1, A), jobs).map((f) => f.color)).toEqual([BLUE, GREY, RED]);
  });

  test("a loaded spool holds a color when it is the same material and the same to the eye", () => {
    expect(trayHolding({ type: "PLA", color: "#0BCB39" }, loaded)?.label).toBe("AMS 1 slot 1");
    expect(trayHolding({ type: "PLA", color: WHITE }, loaded)).toBeNull();
    expect(trayHolding({ type: "PETG", color: GREEN }, loaded)).toBeNull();
    expect(trayHolding({ type: "PLA", color: GREEN }, [tray(0, "")])).toBeNull();
  });
});

describe("the log as a conversation reads it", () => {
  const works = [
    work(14, A, {
      title: "Lacing Christmas bulbs",
      who: "Robin",
      summary: "Eighteen bulbs with grey caps, six each in green, blue and red, on three plates.",
    }),
    work(15, B, {
      title: "Tree topper",
      who: "Sam",
      summary: "A 6.5 inch topper in red with white lettering.",
      filaments: [
        { type: "PLA", color: RED },
        { type: "PLA", color: WHITE },
      ],
    }),
  ];
  const jobs = [
    job(89, 14, "printing", [GREY, GREEN]),
    job(90, 14, "draft", [GREY, BLUE]),
    job(91, 14, "draft", [GREY, RED]),
  ];
  const read = (session: string, trays: Tray[] | null = loaded) =>
    describeWorklog({
      works,
      jobs,
      trays,
      now,
      session,
      changes: [{ ms: now - 2 * HOUR, detail: "AMS 1 slot 1: white PLA to green PLA" }],
    });

  test("the conversation planning in white is told white is not loaded, and what the spools are for", () => {
    const log = read(B);
    expect(log).toContain(
      '#14 "Lacing Christmas bulbs" for Robin, another conversation: printing (job 89 printing; jobs 90, 91 sliced, nobody asked yet). Eighteen bulbs',
    );
    expect(log).toContain(
      '#15 "Tree topper" for Sam, this conversation: planned (nothing sliced yet).',
    );
    expect(log).toMatch(/Filament: red PLA \(in AMS 1 slot 3\), white PLA \(NOT LOADED\)\./);
    expect(log).toContain("AMS 1 slot 1 green PLA: #14");
    expect(log).toContain("AMS 1 slot 3 red PLA: #14, #15");
    expect(log).toContain("AMS 1 slot 1: white PLA to green PLA");
    // Printing comes before planned, whichever was filed last.
    expect(log.indexOf("#14")).toBeLessThan(log.indexOf("#15"));
  });

  test("each conversation sees the same entries, with its own marked", () => {
    expect(read(A)).toContain('#14 "Lacing Christmas bulbs" for Robin, this conversation');
    expect(read(A)).toContain('#15 "Tree topper" for Sam, another conversation');
  });

  test("it never shows which conversation an entry came from", () => {
    expect(read(B)).not.toContain("+1555");
    expect(read(B)).not.toContain("imessage:");
  });

  test("with the printer unreadable it still lists the work, and claims nothing about the AMS", () => {
    const log = read(B, null);
    expect(log).toContain("Filament: red PLA, white PLA.");
    expect(log).not.toContain("NOT LOADED");
    expect(log).not.toContain("What is loaded");
  });

  test("work that is over stays a day, as the reason its spools are still loaded; lapsed and dropped work does not show", () => {
    const done = work(9, A, { title: "Wreath", touchedMs: now - 5 * HOUR });
    const lapsed = work(8, A, { title: "Old idea", touchedMs: now - LAPSE_MS - HOUR });
    const dropped = work(7, A, { title: "Dropped", closedMs: now - HOUR });
    const log = describeWorklog({
      works: [done, lapsed, dropped],
      jobs: [{ ...job(70, 9, "finished", [GREY]), updatedMs: now - 5 * HOUR }],
      trays: loaded,
      now,
      session: B,
      changes: [],
    });
    expect(log).toContain('#9 "Wreath"');
    expect(log).toContain("Used: gray PLA (in AMS 1 slot 4).");
    expect(log).not.toContain("Old idea");
    expect(log).not.toContain("Dropped");
    const dayLater = describeWorklog({
      works: [done],
      jobs: [{ ...job(70, 9, "finished", [GREY]), updatedMs: now - 5 * HOUR }],
      trays: loaded,
      now: now + 24 * HOUR,
      session: B,
      changes: [],
    });
    expect(dayLater).toContain("Nothing is filed");
  });
});

describe("which entry a slice or a job is filed under", () => {
  const mine = work(1, A);
  const theirs = work(2, B);
  const ask = (works: Work[], workId?: number, jobs: Job[] = []) =>
    workFor({ works, jobs, session: A, workId, now });

  test("the conversation's one open entry, without being told", () => {
    expect(ask([mine, theirs])).toEqual({ work: mine });
  });

  test("nothing filed: refused, with how to file", () => {
    const r = ask([theirs]);
    expect("error" in r && r.error).toContain("print_worklog submit");
  });

  test("another conversation's entry does not cover this one", () => {
    const r = ask([mine, theirs], 2);
    expect("error" in r && r.error).toContain("belongs to another conversation");
  });

  test("two open entries: it has to be said which", () => {
    const r = ask([mine, work(3, A)]);
    expect("error" in r && r.error).toContain("more than one piece of work open");
    expect(ask([mine, work(3, A)], 3)).toEqual({ work: work(3, A) });
  });

  test("work that is all printed does not take the next print: that is new work", () => {
    const r = ask([mine], undefined, [job(1, 1, "finished")]);
    expect("error" in r && r.error).toContain("print_worklog submit");
    // Unless it is named: one more plate of the same thing.
    expect(ask([mine], 1, [job(1, 1, "finished")])).toEqual({ work: mine });
  });

  test("a closed entry takes nothing, named or not", () => {
    const closed = work(1, A, { closedMs: now });
    expect("error" in ask([closed])).toBe(true);
    const r = ask([closed], 1);
    expect("error" in r && r.error).toContain("was closed");
  });
});

describe("what changed in the AMS", () => {
  test("each slot that holds something else, in words; a slot that did not change is not mentioned", () => {
    const before = slimTrays([tray(0, WHITE), tray(1, BLUE), tray(2, ""), tray(3, GREY)]);
    const after = slimTrays([tray(0, GREEN), tray(1, BLUE), tray(2, RED), tray(3, "")]);
    expect(amsChanges(before, after)).toEqual([
      "AMS 1 slot 1: white PLA to green PLA",
      "AMS 1 slot 3: empty to red PLA",
      "AMS 1 slot 4: gray PLA to empty",
    ]);
    expect(amsChanges(after, after)).toEqual([]);
    expect(amsChanges(slimTrays([tray(0, GREEN)]), slimTrays([tray(0, GREEN, "PETG")]))).toEqual([
      "AMS 1 slot 1: green PLA to green PETG",
    ]);
  });
});

describe("the store behind the log", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const fresh = () => {
    const d = mkdtempSync(join(tmpdir(), "printer-worklog-"));
    dirs.push(d);
    return d;
  };
  const newJob = (s: PrinterStore, session: string, workId: number | null = null) =>
    s.createJob({
      title: "Cube",
      requester: "Sam",
      requesterHandle: "+15555550101",
      originSession: session,
      originChat: "",
      file: "",
      source: "",
      plate: 1,
      plateType: "",
      needs: [{ index: 1, type: "PLA", color: GREEN, grams: 3 }],
      estimateS: 60,
      weightG: 3,
      settings: {},
      preview: "",
      workId,
    });

  test("an entry, its jobs, and what the AMS did are all read back", () => {
    const s = new PrinterStore(fresh());
    const w = s.createWork({
      sessionKey: A,
      title: "Cube",
      who: "Sam",
      summary: "A test cube.",
      filaments: [{ type: "PLA", color: GREEN }],
    });
    const j = newJob(s, A, w.id);
    expect(s.job(j.id)?.workId).toBe(w.id);
    expect(s.jobsOfWork([w.id]).map((x) => x.id)).toEqual([j.id]);
    expect(s.recentWork(Date.now() - HOUR).map((x) => x.id)).toEqual([w.id]);
    s.closeWork(w.id, "changed their mind");
    expect(s.work(w.id)?.closedMs).not.toBeNull();
    expect(s.lastAmsState()).toBeNull();
    s.recordAms({ fingerprint: "a", trays: [] }, ["AMS 1 slot 1: white PLA to green PLA"]);
    expect(s.lastAmsState()?.fingerprint).toBe("a");
    expect(s.amsChanges(0).map((c) => c.detail)).toEqual(["AMS 1 slot 1: white PLA to green PLA"]);
    s.close();
  });

  test("an entry whose only life is a print still running is not forgotten", () => {
    const dir = fresh();
    const s = new PrinterStore(dir);
    const w = s.createWork({
      sessionKey: A,
      title: "Long",
      who: "Sam",
      summary: "x",
      filaments: [],
    });
    const j = newJob(s, A, w.id);
    s.updateJob(j.id, { status: "printing" });
    s.db.query("UPDATE work SET touched_ms = 1").run();
    s.db.query("UPDATE jobs SET updated_ms = 1").run();
    expect(s.recentWork(Date.now() - HOUR).map((x) => x.id)).toEqual([w.id]);
    s.db.query("UPDATE jobs SET status = 'finished'").run();
    expect(s.recentWork(Date.now() - HOUR)).toEqual([]);
    s.close();
  });

  // The log arrived with prints already underway. A database from before it
  // has jobs and no work: the open, recent ones are filed once, from the job.
  test("jobs older than the log: the open, recent ones are filed once, the rest left alone", () => {
    const dir = fresh();
    mkdirSync(join(dir, "printer"), { recursive: true });
    const old = new Database(join(dir, "printer", "printer.db"));
    old.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      requester TEXT NOT NULL DEFAULT '', requester_handle TEXT NOT NULL DEFAULT '', origin_session TEXT NOT NULL,
      origin_chat TEXT NOT NULL DEFAULT '', file TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', plate INTEGER NOT NULL DEFAULT 1,
      plate_type TEXT NOT NULL DEFAULT '', needs TEXT NOT NULL DEFAULT '[]', prefer TEXT NOT NULL DEFAULT '{}',
      estimate_s INTEGER NOT NULL DEFAULT 0, weight_g REAL NOT NULL DEFAULT 0, settings TEXT NOT NULL DEFAULT '{}',
      preview TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', design_note TEXT NOT NULL DEFAULT '',
      remote_name TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, started_ms INTEGER,
      ended_ms INTEGER, end_note TEXT NOT NULL DEFAULT '', final_photo TEXT NOT NULL DEFAULT '', timelapse TEXT NOT NULL DEFAULT '')`);
    const add = old.query(
      "INSERT INTO jobs (token, title, requester, origin_session, file, needs, status, created_ms, updated_ms) VALUES (?, ?, 'Robin', ?, '', ?, ?, ?, ?)",
    );
    const t = Date.now();
    const needs = JSON.stringify([{ index: 1, type: "PLA", color: GREEN, grams: 4 }]);
    add.run("a", "Bulbs, plate 1", A, needs, "printing", t - HOUR, t - HOUR);
    add.run("b", "Bulbs, plate 2", A, needs, "draft", t - HOUR, t - HOUR);
    add.run("c", "Finished thing", A, needs, "finished", t - HOUR, t - HOUR);
    add.run("d", "A draft from last month", B, needs, "draft", t - 900 * HOUR, t - 900 * HOUR);
    // Marked printing since the day before yesterday: a print whose end went unseen, not one underway.
    add.run("e", "Stuck since Saturday", B, needs, "printing", t - 30 * HOUR, t - 30 * HOUR);
    old.close();

    const s = new PrinterStore(dir);
    const filed = s.jobs({ limit: 10 }).map((j) => [j.title, j.workId !== null]);
    expect(filed).toEqual([
      ["Stuck since Saturday", false],
      ["A draft from last month", false],
      ["Finished thing", false],
      ["Bulbs, plate 2", true],
      ["Bulbs, plate 1", true],
    ]);
    const w = s.work(s.jobs({ limit: 10 })[4]!.workId!)!;
    expect(w).toMatchObject({
      sessionKey: A,
      title: "Bulbs, plate 1",
      who: "Robin",
      filaments: [{ type: "PLA", color: GREEN }],
    });
    // Once. A job made unfiled after that stays unfiled, and the gate refuses it.
    const later = newJob(s, A);
    s.close();
    const again = new PrinterStore(dir);
    expect(again.job(later.id)?.workId).toBeNull();
    expect(again.recentWork(0)).toHaveLength(2);
    again.close();
  });
});

describe("who approves their own prints", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-self-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const KAY = "+15555550101";

  test("being put forward is not being allowed: only an approver's yes to that ask turns it on", () => {
    const s = new PrinterStore(dir);
    s.proposeSelfApprover(KAY, "Kay", 5);
    expect(s.approvesOwnPrints(KAY)).toBe(false);
    expect(s.selfApprovers()).toMatchObject([{ handle: KAY, name: "Kay", grantedMs: null }]);
    // A yes to some other ask is not a yes to this one.
    expect(s.confirmSelfApprover(KAY, "+15555550100", 6)).toBe(false);
    expect(s.confirmSelfApprover(KAY, "+15555550100", null)).toBe(false);
    expect(s.approvesOwnPrints(KAY)).toBe(false);
    expect(s.confirmSelfApprover(KAY, "+15555550100", 5)).toBe(true);
    expect(s.approvesOwnPrints(KAY)).toBe(true);
    expect(s.selfApproverByAsk(5)?.handle).toBe(KAY);
    s.close();
  });

  test("asking again for someone already allowed takes nothing away", () => {
    const s = new PrinterStore(dir);
    s.proposeSelfApprover(KAY, "Kay", 9);
    expect(s.approvesOwnPrints(KAY)).toBe(true);
    s.close();
  });

  test("revoked is off at once, and a new ask needs a new yes", () => {
    const s = new PrinterStore(dir);
    expect(s.revokeSelfApprover(KAY)).toBe(true);
    expect(s.approvesOwnPrints(KAY)).toBe(false);
    expect(s.revokeSelfApprover(KAY)).toBe(false);
    expect(s.selfApprovers()).toEqual([]);
    s.proposeSelfApprover(KAY, "Kay", 12);
    expect(s.approvesOwnPrints(KAY)).toBe(false);
    expect(s.confirmSelfApprover(KAY, "+15555550100", 12)).toBe(true);
    expect(s.approvesOwnPrints(KAY)).toBe(true);
    s.close();
  });
});
