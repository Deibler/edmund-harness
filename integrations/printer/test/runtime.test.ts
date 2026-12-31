import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { mountFor } from "../../../src/web/mounts.ts";
import { until } from "../../../tests/helpers/wait.ts";
import { PrinterLink } from "../src/link.ts";
import { type PrinterState, normalize } from "../src/report.ts";
import { PrinterRuntime } from "../src/runtime.ts";
import { jobDir, readRuntimeInfo } from "../src/settings.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const sources = () => [
  "tools.ts",
  "index.ts",
  ...["src", "tools"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `${dir}/${f}`),
  ),
];

describe("what can move the printer, structurally", () => {
  test("no file builds a pause command", () => {
    for (const f of sources()) {
      expect([f, /command:\s*"pause"/.test(read(f))]).toEqual([f, false]);
    }
  });

  test("the link refuses a pause from any caller, connected or not", async () => {
    const link = new PrinterLink({ host: "127.0.0.1", accessCode: "x", serial: "x" });
    await expect(link.command("print", { command: "pause", param: "" })).rejects.toThrow(
      "does not pause",
    );
  });

  // The daemon closes the link and then the store behind it. A report that
  // arrived in between reached the closed store, and that unhandled error ended
  // the shutdown early, before the workers were stopped.
  test("a closed link hands on nothing that arrives late", () => {
    let reports = 0;
    const link = new PrinterLink({
      host: "127.0.0.1",
      accessCode: "x",
      serial: "x",
      onState: () => {
        reports += 1;
      },
    });
    const arrive = (link as unknown as { onMessage(payload: string): void }).onMessage.bind(link);
    const report = JSON.stringify({ print: { command: "push_status", gcode_state: "RUNNING" } });

    arrive(report);
    expect(reports).toBe(1);
    link.close();
    arrive(report);
    expect(reports).toBe(1);
  });

  test("print, cancel and resume are sent only by the daemon's runtime", () => {
    for (const f of sources()) {
      const s = read(f);
      const sendsPrint = /\.command\(\s*"print"/.test(s);
      expect([f, sendsPrint]).toEqual([f, f === "src/runtime.ts"]);
    }
    expect(read("src/runtime.ts")).toContain('command: "project_file"');
    // The tool side has a path to the runtime for these, and none of its own.
    expect(read("src/access.ts")).not.toContain('"print"');
  });

  test("Bambu Connect is driven only by the daemon's runtime", () => {
    for (const f of sources()) {
      const drives = /new BambuConnect\(|\.connect\.send\(/.test(read(f));
      expect([f, drives]).toEqual([f, f === "src/runtime.ts"]);
    }
  });

  test("the runtime checks the gate before every start and every control", () => {
    const s = read("src/runtime.ts");
    const start = s.slice(s.indexOf("async startJob("), s.indexOf("private async sendOverLan("));
    const gate = start.indexOf("checkStartGate");
    expect(gate).toBeGreaterThan(-1);
    // Both routes are reached from startJob only, after the gate.
    for (const route of ["this.sendOverLan(", "this.sendThroughConnect("]) {
      expect(start.indexOf(route)).toBeGreaterThan(gate);
      expect(s.split(route).length - 1).toBe(1);
    }
    const lan = s.slice(
      s.indexOf("private async sendOverLan("),
      s.indexOf("private async sendThroughConnect("),
    );
    expect(lan).toContain('"project_file"');
    expect(s.split('"project_file"').length - 1).toBe(1);
    const control = s.slice(s.indexOf("async control("), s.indexOf("/* ── HTTP"));
    expect(control.indexOf("checkControlGate")).toBeLessThan(control.indexOf(".command("));
  });
});

describe("slicer runs leave nothing behind", () => {
  test("every slicer call names where its result goes", () => {
    // The CLI writes result.json into its working directory when there is no
    // --outputdir: an export run from the daemon once left one in the repo root.
    const tools = read("tools/makerworld.ts");
    const exportCall = tools.slice(
      tools.indexOf('"--export-stls"'),
      tools.indexOf('"--export-stls"') + 400,
    );
    expect(exportCall).toContain("cwd: partsDir");
    expect(read("src/slicer.ts")).toContain('"--outputdir"');
  });
});

describe("the runtime over its own HTTP surface", () => {
  const dir = mkdtempSync(join(tmpdir(), "printer-runtime-"));
  let rt: PrinterRuntime;
  let base = "";
  let secret = "";

  beforeAll(() => {
    const chat = join(dir, "chat.db");
    const db = new Database(chat);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, handle_id INTEGER, is_from_me INTEGER,
      date INTEGER, attributedBody BLOB, associated_message_guid TEXT, associated_message_type INTEGER);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT); CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);`);
    db.close();
    const config = {
      paths: { chat_db: chat, data_dir: dir },
      security: { operator_handles: ["+15555550100"] },
      alerts: { operator_handle: "" },
      owner: { name: "Alex Example" },
      shelf: { origin: "https://print.example.com" },
      claude: { model: "test-model", agent_model: "" },
      printer: { enabled: true, host: "127.0.0.1", access_code: "12345678", serial: "SERIAL" },
    } as unknown as Config;
    rt = new PrinterRuntime(config, { ...configPrinter(), host: "127.0.0.1" }, dir, () => {});
    rt.start();
    const info = readRuntimeInfo(dir)!;
    base = `http://127.0.0.1:${info.port}`;
    secret = info.secret;
  });
  afterAll(async () => {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const api = (p: string, body?: unknown, auth = true) =>
    fetch(`${base}${p}`, {
      method: body === undefined ? "GET" : "POST",
      headers: auth ? { Authorization: `Bearer ${secret}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("the API answers only to the secret", async () => {
    expect((await api("/api/state", undefined, false)).status).toBe(403);
    expect((await api("/api/state")).status).toBe(200);
  });

  test("pause does not exist", async () => {
    const r = (await (await api("/api/control", { action: "pause", session: "s" })).json()) as {
      ok: boolean;
      message: string;
    };
    expect(r.ok).toBe(false);
    expect(r.message).toContain("does not pause");
  });

  test("a start with no approval is refused with its reasons", async () => {
    const job = rt.store.createJob({
      title: "Cube",
      requester: "Sam",
      requesterHandle: "",
      originSession: "imessage:dm:+15555550101",
      originChat: "",
      file: join(dir, "none.gcode.3mf"),
      source: "",
      plate: 1,
      plateType: "Textured PEI Plate",
      needs: [],
      estimateS: 60,
      weightG: 1,
      settings: {},
      preview: "",
    });
    const r = (await (
      await api("/api/start", { jobId: job.id, session: "imessage:dm:+15555550101", frameId: null })
    ).json()) as {
      ok: boolean;
      problems: string[];
    };
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("Nobody has been asked");
    expect(rt.store.job(job.id)?.status).toBe("draft");
  });

  test("a cancel with no yes is refused", async () => {
    const r = (await (await api("/api/control", { action: "cancel", session: "s" })).json()) as {
      ok: boolean;
      problems: string[];
    };
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("Nobody has been asked");
  });

  test("the page exists only for a real job past draft, behind its token", async () => {
    const job = rt.store.jobs({ limit: 1 })[0]!;
    expect((await fetch(`${base}/print/${job.token}/`)).status).toBe(404);
    rt.store.updateJob(job.id, { status: "awaiting_approval" });
    const page = await fetch(`${base}/print/${job.token}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Cube");
    expect((await fetch(`${base}/print/${"0".repeat(32)}/`)).status).toBe(404);
    expect((await fetch(`${base}/print/${job.token}/frame.jpg`)).status).toBe(404);
  });

  test("the public host is told where the page lives", () => {
    expect(mountFor(dir, "/print/abc/")).toBe(Number(new URL(base).port));
    expect(mountFor(dir, "/api/state")).toBeNull();
  });

  // While a start is underway the printer can report the last print's FINISH
  // once more. That report used to end the new job before it had begun.
  test("a print that has not begun is not ended by the last one's finish", async () => {
    const job = rt.store.createJob({
      title: "Bracket",
      requester: "",
      requesterHandle: "",
      originSession: "s",
      originChat: "",
      file: "",
      source: "",
      plate: 1,
      plateType: "",
      needs: [],
      estimateS: 0,
      weightG: 0,
      settings: {},
      preview: "",
    });
    rt.store.updateJob(job.id, { status: "starting" });
    const report = (gcode_state: string): PrinterState =>
      normalize({ command: "push_status", gcode_state, subtask_name: "Earlier print" });
    const follow = (
      rt as unknown as { followJob(st: PrinterState, prev: PrinterState | null): Promise<void> }
    ).followJob.bind(rt);
    try {
      expect(rt.store.job(job.id)?.startedMs).toBeNull();
      await follow(report("FINISH"), report("RUNNING"));
      expect(rt.store.job(job.id)?.status).toBe("starting");
      expect(rt.store.job(job.id)?.endedMs).toBeNull();
    } finally {
      rt.store.updateJob(job.id, { status: "cancelled" });
    }
  });

  /* ── what was added with the work log and self-approval ─────────────── */

  const APPROVER = "+15555550100";
  const KAY = "+15555550101";
  const KAY_DM = `imessage:dm:${KAY}`;
  let said = 0;
  /** Put a message into the temporary chat.db, as Messages would. */
  function say(chatGuid: string, from: string, text: string, atMs: number) {
    const db = new Database(join(dir, "chat.db"));
    const id = (table: string, col: string, value: string) => {
      const found = db.query(`SELECT ROWID AS id FROM ${table} WHERE ${col} = ?`).get(value) as {
        id: number;
      } | null;
      if (found) return found.id;
      db.query(`INSERT INTO ${table} (${col}) VALUES (?)`).run(value);
      return (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
    };
    const chat = id("chat", "guid", chatGuid);
    const handle = id("handle", "id", from);
    said += 1;
    db.query(
      "INSERT INTO message (guid, text, handle_id, is_from_me, date, associated_message_type) VALUES (?, ?, ?, 0, ?, 0)",
    ).run(`said-${said}`, text, handle, (atMs - 978_307_200_000) * 1_000_000);
    const message = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
    db.query("INSERT INTO chat_message_join VALUES (?, ?)").run(chat, message);
    db.close();
  }
  const jobFor = (session: string, handle: string, title: string) =>
    rt.store.createJob({
      title,
      requester: "Kay",
      requesterHandle: handle,
      originSession: session,
      originChat: `any;-;${handle}`,
      file: join(dir, "none.gcode.3mf"),
      source: "",
      plate: 1,
      plateType: "Textured PEI Plate",
      needs: [],
      estimateS: 60,
      weightG: 1,
      settings: {},
      preview: "",
      workId: rt.store.createWork({
        sessionKey: session,
        title,
        who: "Kay",
        summary: "A test print.",
        filaments: [],
      }).id,
    });
  const askToStart = (jobId: number, chatGuid: string, session: string, askedMs: number) =>
    rt.store.createApproval({
      jobId,
      action: "start",
      chatGuid,
      sessionKey: session,
      askedMs,
      askText: "print it?",
      trays: "",
      plan: null,
    });

  test("letting someone approve their own prints takes the approver's yes, read from Messages", () => {
    const chat = `any;-;${APPROVER}`;
    const askedMs = Date.now() - 60_000;
    const ask = rt.store.createApproval({
      jobId: null,
      action: "grant",
      chatGuid: chat,
      sessionKey: `imessage:dm:${APPROVER}`,
      askedMs,
      askText: "let Kay approve her own prints?",
      trays: "",
      plan: null,
      target: KAY,
    });
    rt.store.proposeSelfApprover(KAY, "Kay", ask.id);
    rt.checkApprovals();
    expect(rt.store.approvesOwnPrints(KAY)).toBe(false);
    // Kay saying yes to it herself, in that chat or any other, is nobody's yes.
    say(chat, KAY, "yes", askedMs + 5_000);
    rt.checkApprovals();
    expect(rt.store.approvesOwnPrints(KAY)).toBe(false);
    say(chat, APPROVER, "yes", askedMs + 10_000);
    rt.checkApprovals();
    expect(rt.store.approvesOwnPrints(KAY)).toBe(true);
    expect(rt.store.approval(ask.id)?.status).toBe("approved");
  });

  test("her yes then counts for a print of her own, and for nobody else's", () => {
    const askedMs = Date.now() - 50_000;
    const hers = jobFor(KAY_DM, KAY, "Hers");
    const a = askToStart(hers.id, `any;-;${KAY}`, KAY_DM, askedMs);
    rt.store.updateJob(hers.id, { status: "awaiting_approval" });
    // Someone the approver has not allowed, asked the same way in their own chat.
    const OTHER = "+15555550102";
    const theirs = jobFor(`imessage:dm:${OTHER}`, OTHER, "Theirs");
    const b = askToStart(theirs.id, `any;-;${OTHER}`, `imessage:dm:${OTHER}`, askedMs);
    rt.store.updateJob(theirs.id, { status: "awaiting_approval" });
    say(`any;-;${KAY}`, KAY, "yes", askedMs + 5_000);
    say(`any;-;${OTHER}`, OTHER, "yes", askedMs + 5_000);
    rt.checkApprovals();
    expect(rt.store.approval(a.id)).toMatchObject({ status: "approved", decidedBy: KAY });
    expect(rt.store.job(hers.id)?.status).toBe("approved");
    expect(rt.store.approval(b.id)?.status).toBe("pending");
    expect(rt.store.job(theirs.id)?.status).toBe("awaiting_approval");
  });

  test("her own yes does not start her print until she has confirmed the filament", async () => {
    const hers = rt.store.jobs({ session: KAY_DM, limit: 1 })[0]!;
    const r = (await (
      await api("/api/start", { jobId: hers.id, session: KAY_DM, frameId: null })
    ).json()) as { ok: boolean; problems: string[] };
    expect(r.ok).toBe(false);
    expect(r.problems.join(" | ")).toContain("confirms the filament first");
    expect(r.problems.join(" | ")).not.toContain("not come from an approver");
    // Taken away, her yes is nobody's again.
    rt.store.revokeSelfApprover(KAY);
    const after = (await (
      await api("/api/start", { jobId: hers.id, session: KAY_DM, frameId: null })
    ).json()) as { ok: boolean; problems: string[] };
    expect(after.problems.join(" | ")).toContain("No yes from the approver");
  });

  test("a print that is not in the work log does not start", async () => {
    const job = rt.store.createJob({
      title: "Unfiled",
      requester: "Sam",
      requesterHandle: "",
      originSession: "s",
      originChat: "",
      file: "",
      source: "",
      plate: 1,
      plateType: "",
      needs: [],
      estimateS: 0,
      weightG: 0,
      settings: {},
      preview: "",
    });
    const r = (await (
      await api("/api/start", { jobId: job.id, session: "s", frameId: null })
    ).json()) as { problems: string[] };
    expect(r.problems.join(" | ")).toContain("not in the shared work log");
    rt.store.updateJob(job.id, { status: "cancelled" });
  });

  // A print's end is seen as a step between two reports. One job stayed
  // "printing" for two days because the daemon was restarted across that step.
  test("a job whose end nobody saw is closed from what the printer says now", () => {
    const printing = (title: string, startedAgoMs: number) => {
      const j = jobFor("s", "", title);
      rt.store.updateJob(j.id, {
        status: "printing",
        startedMs: Date.now() - startedAgoMs,
        remoteName: `${title}.3mf`,
      });
      return j.id;
    };
    const report = (gcode_state: string, task: string): PrinterState =>
      normalize({ command: "push_status", gcode_state, subtask_name: task });
    const HOUR = 3600_000;
    const alsoGone = printing("Named", HOUR);
    const movedOn = printing("MovedOn", HOUR);
    const running = printing("Running", HOUR);
    const justSent = printing("JustSent", 30_000);
    const status = (id: number) => rt.store.job(id)?.status;

    rt.closeUnseenEnds(report("RUNNING", "Running.3mf"));
    expect(status(running)).toBe("printing");
    expect(status(justSent)).toBe("printing");
    // The printer is on another print and cannot say how these two went.
    expect(status(movedOn)).toBe("ended");
    expect(status(alsoGone)).toBe("ended");
    expect(rt.store.job(movedOn)?.endNote).toContain("was not seen");
    expect(rt.store.job(movedOn)?.endedMs).not.toBeNull();

    // The printer still names the print: its own word on how it ended.
    rt.closeUnseenEnds(report("FINISH", "Running.3mf"));
    expect(status(running)).toBe("finished");
    const failed = printing("Failed", HOUR);
    rt.closeUnseenEnds(report("FAILED", "Failed.3mf"));
    expect(status(failed)).toBe("failed");
    rt.store.updateJob(justSent, { status: "cancelled" });
  });

  test("an error watch is kept told what it last saw, for the first look after a restart", () => {
    const withError = normalize({
      command: "push_status",
      gcode_state: "RUNNING",
      subtask_name: "Bulbs",
      hms: [{ attr: 0x05000200, code: 0x0003000a }],
    });
    const w = rt.store.addWatch({ sessionKey: "s", kind: "error", repeat: true });
    expect(rt.store.watch(w.id)?.baseline).toBe("");
    const evaluate = (
      rt as unknown as { evaluate(prev: PrinterState | null, cur: PrinterState): void }
    ).evaluate.bind(rt);
    // A look with nothing new in it: nothing fires, and the watch now knows what is standing.
    evaluate(withError, withError);
    expect(rt.store.watch(w.id)?.firedMs).toBeNull();
    expect(rt.store.watch(w.id)?.baseline).toBe("83886592:196618");
    // The restart: no earlier report, the same error. It is not announced again.
    evaluate(null, withError);
    expect(rt.store.watch(w.id)?.firedMs).toBeNull();
    rt.store.removeWatch(w.id, "s");
  });

  test("the AMS is written down when it changes and has settled, with what changed", () => {
    const ams = (color: string): PrinterState =>
      normalize({
        command: "push_status",
        gcode_state: "IDLE",
        ams: {
          ams: [
            {
              id: "0",
              tray: [
                { id: "0", state: 11, tray_type: "PLA", tray_color: color, tray_info_idx: "GFL99" },
                { id: "1", state: 10 },
              ],
            },
          ],
        },
      });
    const settle = (rt as unknown as { trays: { fp: string; since: number } }).trays;
    const changes = () => rt.store.amsChanges(0).map((c) => c.detail);
    // Still settling: a swap reads as several changes while the spool is read.
    settle.since = Date.now();
    rt.noteAms(ams("FFFFFFFF"));
    expect(rt.store.lastAmsState()).toBeNull();
    settle.since = 0;
    rt.noteAms(ams("FFFFFFFF"));
    expect(rt.store.lastAmsState()).not.toBeNull();
    expect(changes()).toEqual([]);
    rt.noteAms(ams("FFFFFFFF"));
    rt.noteAms(ams("0ACC38FF"));
    expect(changes()).toEqual(["AMS 1 slot 1: white PLA to green PLA"]);
    // A runtime started later sees a change made while none was running.
    const forgot = rt as unknown as { amsLogged: unknown; amsLoaded: boolean };
    forgot.amsLogged = null;
    forgot.amsLoaded = false;
    rt.noteAms(ams("F72323FF"));
    expect(changes()[0]).toBe("AMS 1 slot 1: green PLA to red PLA");
  });

  test("a 3D view built from a file that was swapped meanwhile is not kept", async () => {
    // Nothing to draw in it, so what the build leaves is its error.
    const file = join(dir, "empty.gcode.3mf");
    writeFileSync(file, "not a zip");
    const job = (title: string) =>
      rt.store.createJob({
        title,
        requester: "Sam",
        requesterHandle: "",
        originSession: "imessage:dm:+15555550101",
        originChat: "",
        file,
        source: "",
        plate: 1,
        plateType: "",
        needs: [],
        estimateS: 60,
        weightG: 1,
        settings: {},
        preview: "",
      });
    const kept = job("Kept");
    const swapped = job("Swapped");
    expect([rt.ensureViewer(kept), rt.ensureViewer(swapped)]).toEqual(["building", "building"]);
    rt.store.updateJob(swapped.id, { plate: 2 });
    const builds = (rt as unknown as { viewerBuilds: Set<number> }).viewerBuilds;
    await until(() => builds.size === 0);
    const has = (id: number) => existsSync(join(jobDir(dir, id), "viewer.json"));
    expect({ kept: has(kept.id), swapped: has(swapped.id) }).toEqual({
      kept: true,
      swapped: false,
    });
  });
});

function configPrinter() {
  return {
    enabled: true,
    host: "127.0.0.1",
    access_code: "12345678",
    serial: "SERIAL",
    name: "the printer",
    approvers: [],
    approver_name: "",
    plate: "textured_pei" as const,
    timelapse: true,
    slicer_path: "/nonexistent",
    page_origin: "",
    vision_model: "",
    approval_ttl_hours: 12,
    auto_progress: [25, 50, 75],
    first_layer_check: true,
    camera_fps: 1,
    send_via: "auto" as const,
    // Never the real app on the machine running the tests.
    bambu_connect_app: "/nonexistent/Bambu Connect.app",
  };
}
