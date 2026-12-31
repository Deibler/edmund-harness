import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolResult } from "../../../src/mcp/tools/types.ts";
import { trayLabel } from "../src/describe.ts";
import { jobDir } from "../src/settings.ts";
import { PrinterStore } from "../src/store.ts";
import { printerTools } from "../tools.ts";

const dir = mkdtempSync(join(tmpdir(), "printer-tools-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const A_PRINTER = { enabled: true, host: "192.0.2.1", access_code: "12345678", serial: "SERIAL" };
/** Enabled with no printer named: nothing here tries to reach one. */
const NO_PRINTER = { enabled: true };

function tools(sessionKey: string, printer: Record<string, unknown> = A_PRINTER) {
  const ctx = {
    config: {
      printer,
      security: { operator_handles: ["+15555550100"] },
      alerts: { operator_handle: "" },
      owner: { name: "Alex Example" },
      shelf: { origin: "" },
      claude: { model: "m", agent_model: "" },
      paths: { chat_db: join(dir, "none.db"), data_dir: dir },
    },
    sessionKey,
    chatGuids: [],
    sandboxPath: dir,
    dataDir: dir,
    // Two people are saved as Sam, one as Kay.
    contacts: {
      displayName: (h: string) => ({ "+15555550101": "Kay", "+15555550100": "Alex" })[h] ?? null,
      canon: (h: string) => h,
      peopleNamed: (name: string) =>
        ({
          kay: [{ name: "Kay", handles: ["+15555550101"] }],
          sam: [
            { name: "Sam One", handles: ["+15555550111"] },
            { name: "Sam Two", handles: ["+15555550112"] },
          ],
        })[name.toLowerCase()] ?? [],
    },
  } as unknown as ToolContext;
  return Object.fromEntries(printerTools(ctx).map((t) => [t.name, t]));
}
const textOf = (r: ToolResult) =>
  r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("the tool surface", () => {
  const t = tools("imessage:dm:+15555550101");

  test("every tool the manifest promises exists, and nothing else", () => {
    const manifest = readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8");
    const promised = [...manifest.matchAll(/^\s+- ((?:printer|print|makerworld)_[a-z_]+)$/gm)]
      .map((m) => m[1])
      .sort();
    expect(Object.keys(t).sort()).toEqual(promised as string[]);
  });

  test("there is no pause, even when asked for one outside the schema", async () => {
    const r = await t.print_control!.handler({ action: "pause" } as never);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("never pauses");
  });

  test("the approval tool names the approver from config", () => {
    expect(t.print_request_approval!.description).toContain("Ask Alex to approve");
  });

  test("MakerWorld sign-in and packaging belong to the approver's own DM", async () => {
    expect(
      textOf(await t.makerworld_login!.handler({ action: "send_code", email: "a@example.com" })),
    ).toContain("Only Alex");
    expect(textOf(await t.makerworld_package!.handler({ title: "x", summary: "y" }))).toContain(
      "Only Alex",
    );
    const mine = tools("imessage:dm:+15555550100");
    expect(
      textOf(await mine.makerworld_login!.handler({ action: "verify", email: "a@example.com" })),
    ).toContain("Give the code");
  });

  test("error codes decode without a printer", async () => {
    expect(textOf(await t.printer_error_lookup!.handler({ code: "0300-400C" }))).toContain(
      "The task was canceled.",
    );
  });

  test("a disabled section exposes no tools", () => {
    const ctx = { config: { printer: { enabled: false } } } as unknown as ToolContext;
    expect(printerTools(ctx)).toEqual([]);
  });

  test("a print is filed in the shared log before any work on it starts", async () => {
    const kay = tools("imessage:dm:+15555550101", NO_PRINTER);
    const slice = () =>
      kay.print_slice!.handler({
        name: "Cube",
        model: join(dir, "cube.stl"),
        filaments: [{ type: "PLA", color: "#FFFFFF" }],
      });
    const refused = await slice();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("not in the work log yet");
    expect(textOf(refused)).toContain("print_worklog submit");

    // Filing takes what the print is, the colors, and who it is for.
    const submit = (over: Record<string, unknown> = {}) =>
      kay.print_worklog!.handler({
        action: "submit",
        title: "Calibration cube",
        summary: "One 20 mm cube to check the new spool.",
        filaments: [{ type: "PLA", color: "#ffffff" }],
        ...over,
      });
    expect(textOf(await submit({ summary: " " }))).toContain("Give a title and a summary");
    expect(textOf(await submit({ filaments: [] }))).toContain("Say which colors");
    expect(textOf(await submit({ filaments: [{ color: "white" }] }))).toContain("hex value");
    const filed = textOf(await submit());
    expect(filed).toContain("Filed as work #1");
    expect(filed).toContain('#1 "Calibration cube" for Kay, this conversation: planned');
    expect(filed).toContain("Filament: white PLA.");

    // Now the slice gets as far as the slicer, which this machine's test config does not have.
    const sliced = textOf(await slice());
    expect(sliced).toContain("Slicing failed");
    expect(sliced).not.toContain("work log");

    // Every other conversation reads the same entry, and cannot change it.
    const other = tools("imessage:dm:+15555550102", NO_PRINTER);
    const seen = textOf(await other.print_worklog!.handler({ action: "list" }));
    expect(seen).toContain('#1 "Calibration cube" for Kay, another conversation: planned');
    expect(seen).toContain("One 20 mm cube to check the new spool.");
    expect(
      textOf(await other.print_worklog!.handler({ action: "close", work_id: 1, note: "mine now" })),
    ).toContain("belongs to another conversation");
    // And its own slice is not covered by Kay's entry.
    expect(
      textOf(
        await other.print_slice!.handler({
          name: "x",
          model: join(dir, "x.stl"),
          filaments: [{ type: "PLA", color: "#000000" }],
          work_id: 1,
        }),
      ),
    ).toContain("belongs to another conversation");

    // Dropped by its own conversation: no longer current, and the next slice needs a new entry.
    expect(
      textOf(await kay.print_worklog!.handler({ action: "close", work_id: 1, note: "not needed" })),
    ).toContain("Closed #1");
    expect(textOf(await other.print_worklog!.handler({ action: "list" }))).toContain(
      "Nothing is filed",
    );
    expect(textOf(await slice())).toContain("not in the work log yet");
  });

  test("a sub-agent slices for the conversation that sent it, which is the one that files", async () => {
    const helper = tools("agent:agent_20260101T000000_abc_0", NO_PRINTER);
    const sliced = textOf(
      await helper.print_slice!.handler({
        name: "Cube",
        model: join(dir, "cube.stl"),
        filaments: [{ type: "PLA", color: "#FFFFFF" }],
      }),
    );
    expect(sliced).toContain("Slicing failed");
    expect(sliced).not.toContain("work log");
  });

  test("an editable project is not a print, and needs no entry", async () => {
    const kay = tools("imessage:dm:+15555550103", NO_PRINTER);
    const out = textOf(
      await kay.print_slice!.handler({
        name: "Cube",
        model: join(dir, "cube.stl"),
        filaments: [{ type: "PLA", color: "#FFFFFF" }],
        mode: "project",
      }),
    );
    expect(out).not.toContain("work log");
  });

  test("who approves their own prints is the approver's to decide, in their own DM", async () => {
    const kay = tools("imessage:dm:+15555550101");
    for (const action of ["list", "allow", "revoke"]) {
      const r = await kay.print_approvers!.handler({ action, who: "Kay" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Only Alex");
    }
    const alex = tools("imessage:dm:+15555550100");
    expect(textOf(await alex.print_approvers!.handler({ action: "list" }))).toContain(
      "Nobody approves their own prints",
    );
    // A name is a person only when it is exactly one person.
    expect(textOf(await alex.print_approvers!.handler({ action: "allow", who: "Sam" }))).toContain(
      '"Sam" is more than one person: Sam One (+15555550111); Sam Two (+15555550112)',
    );
    expect(textOf(await alex.print_approvers!.handler({ action: "allow", who: "Pat" }))).toContain(
      'Nobody is saved as "Pat"',
    );
    expect(
      textOf(await alex.print_approvers!.handler({ action: "allow", who: "+15555550100" })),
    ).toContain("already an approver");
    expect(textOf(await alex.print_approvers!.handler({ action: "revoke", who: "Kay" }))).toContain(
      "was not approving their own prints",
    );
  });

  test("the list says how each grant was made, so one nobody texted about is not a mystery", async () => {
    const s = new PrinterStore(dir);
    s.proposeSelfApprover("+15555550101", "Kay", null);
    s.confirmSelfApprover("+15555550101", "the operator, at the terminal", null);
    s.proposeSelfApprover("+15555550111", "Sam One", null);
    s.confirmSelfApprover("+15555550111", "+15555550100", null);
    s.close();
    const alex = tools("imessage:dm:+15555550100", NO_PRINTER);
    const list = textOf(await alex.print_approvers!.handler({ action: "list" }));
    expect(list).toMatch(
      /Kay \(\+15555550101\): approves their own prints since .*, turned on by the operator, at the terminal\./,
    );
    expect(list).toMatch(
      /Sam One \(\+15555550111\): .*, turned on by a yes in Messages from \+15555550100\./,
    );
    const after = new PrinterStore(dir);
    after.revokeSelfApprover("+15555550101");
    after.revokeSelfApprover("+15555550111");
    after.close();
  });

  test("the tool cannot turn self-approval on: allow only sends the approver the question", () => {
    const folder = join(import.meta.dir, "..", "tools");
    const tool = readFileSync(join(folder, "approvers.ts"), "utf8");
    expect(tool).toContain('name: "print_approvers"');
    expect(tool).toContain("proposeSelfApprover(");
    expect(tool).not.toContain("confirmSelfApprover(");
    // The only caller of the yes is the daemon's runtime, on a decision read from the chat's record.
    for (const file of readdirSync(folder))
      expect(readFileSync(join(folder, file), "utf8")).not.toContain("confirmSelfApprover(");
    const runtime = readFileSync(join(import.meta.dir, "..", "src", "runtime.ts"), "utf8");
    const confirm = runtime.indexOf("confirmSelfApprover(");
    const read = runtime.indexOf("d = this.decide(a);");
    expect(read).toBeGreaterThan(0);
    expect(confirm).toBeGreaterThan(read);
    expect(runtime).toContain("return findDecision(this.chatDb, a, this.deciders(a), {");
    expect(runtime).toContain("sms: this.textLine(a),");
    expect(runtime.split("confirmSelfApprover(").length - 1).toBe(1);
  });

  test("the finish is chosen every time, and a setting that drops colors is refused before the slicer runs", async () => {
    const kay = tools("imessage:dm:+15555550104", NO_PRINTER);
    const schema = kay.print_slice!.inputSchema;
    const ask = {
      name: "Cube",
      model: join(dir, "cube.stl"),
      filaments: [{ type: "PLA", color: "#FFFFFF" }],
    };
    // No finish, no slice: the fastest preset is not a default any more.
    expect(schema.safeParse(ask).success).toBe(false);
    for (const finish of ["fast", "display", "detail"])
      expect(schema.safeParse({ ...ask, finish }).success).toBe(true);
    expect(schema.safeParse({ ...ask, finish: "pretty" }).success).toBe(false);
    expect(schema.safeParse({ ...ask, finish: "fast", nozzle: "0.2" }).success).toBe(true);
    expect(schema.safeParse({ ...ask, finish: "fast", nozzle: "0.3" }).success).toBe(false);
    // Filed, so that what stops the slice is the setting and not the log.
    await kay.print_worklog!.handler({
      action: "submit",
      title: "Two color tile",
      who: "Kay",
      summary: "A tile in two colors.",
      filaments: [{ type: "PLA", color: "#FFFFFF" }],
    });
    const refused = await kay.print_slice!.handler({
      ...ask,
      finish: "fast",
      settings: { flush_into_objects: true },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("comes out in one color");
    expect(textOf(refused)).not.toContain("Slicing failed");
  });

  test("how a print came out is recorded by its own conversation, once it has printed", async () => {
    const KAY = "imessage:dm:+15555550101";
    const s = new PrinterStore(dir);
    const make = (status: "finished" | "cancelled" | "approved") => {
      const j = s.createJob({
        title: `Outcome ${status}`,
        requester: "Kay",
        requesterHandle: "+15555550101",
        originSession: KAY,
        originChat: "",
        file: "",
        source: "",
        plate: 1,
        plateType: "",
        needs: [],
        estimateS: 60,
        weightG: 1,
        settings: {},
        preview: "",
      });
      s.updateJob(j.id, { status });
      return j.id;
    };
    const finished = make("finished");
    const stopped = make("cancelled");
    const waiting = make("approved");
    s.close();
    const kay = tools(KAY, NO_PRINTER);
    const record = (who: ReturnType<typeof tools>, job_id: number, outcome: string) =>
      who.print_job!.handler({ action: "update", job_id, outcome });
    expect(textOf(await record(kay, finished, "Clean, but the letters are stringy."))).toContain(
      `Recorded for job ${finished}: Clean, but the letters are stringy.`,
    );
    expect(textOf(await record(kay, stopped, "Stopped: first layer lifted."))).toContain(
      "Recorded",
    );
    expect(textOf(await record(kay, waiting, "Looks great"))).toContain("has not printed yet");
    const other = tools("imessage:dm:+15555550102", NO_PRINTER);
    expect(textOf(await record(other, finished, "Mine now"))).toContain(
      "belongs to another conversation",
    );
    const read = new PrinterStore(dir);
    expect(read.job(finished)?.outcome).toBe("Clean, but the letters are stringy.");
    expect(read.job(waiting)?.outcome).toBe("");
    read.close();
    // The job says it back when it is read.
    expect(textOf(await kay.print_job!.handler({ action: "get", job_id: finished }))).toContain(
      "How it came out: Clean, but the letters are stringy.",
    );
  });

  test("a swapped file brings its own plate, picture and settings", async () => {
    const KAY = "imessage:dm:+15555550101";
    /** What the slicer writes for one plate, as far as a job reads it. */
    const sliced = async (name: string, plate: number, over: { picture?: string } = {}) => {
      const from = join(dir, `${name}-parts`);
      mkdirSync(join(from, "Metadata"), { recursive: true });
      writeFileSync(
        join(from, "Metadata", "slice_info.config"),
        `<config><plate><metadata key="index" value="${plate}"/><metadata key="prediction" value="${plate}00"/><metadata key="weight" value="${plate}"/><filament id="1" type="PLA" color="#FFFFFF" used_g="${plate}"/></plate></config>`,
      );
      writeFileSync(join(from, "Metadata", `plate_${plate}.gcode`), "G28\n");
      if (over.picture) writeFileSync(join(from, "Metadata", `plate_${plate}.png`), over.picture);
      const file = join(dir, `${name}.gcode.3mf`);
      await Bun.$`cd ${from} && /usr/bin/zip -qr ${file} Metadata`;
      // What print_slice leaves beside the file.
      writeFileSync(join(dir, `${name}.slice.json`), JSON.stringify({ settings: { layer: name } }));
      return file;
    };
    const kay = tools(KAY, NO_PRINTER);
    await kay.print_worklog!.handler({
      action: "submit",
      title: "Two plates",
      summary: "The second half goes on a plate of its own.",
      filaments: [{ type: "PLA", color: "#ffffff" }],
    });
    const look = () => {
      const s = new PrinterStore(dir);
      const job = s.jobs({ limit: 50 }).find((j) => j.title === "Two plates")!;
      s.close();
      return job;
    };
    const first = await sliced("first", 1, { picture: "picture one" });
    const made = await kay.print_job!.handler({
      action: "create",
      file: first,
      title: "Two plates",
    });
    expect(textOf(made)).toContain("Two plates");
    const job = look();
    expect([job.plate, readFileSync(job.preview, "utf8")]).toEqual([1, "picture one"]);
    // The 3D view its page built from the first file.
    for (const name of ["viewer.json", "viewer.bin"])
      writeFileSync(join(jobDir(dir, job.id), name), "of the first file");

    const swap = async (file: string) =>
      expect(
        (await kay.print_job!.handler({ action: "update", job_id: job.id, file })).isError,
      ).toBeFalsy();
    await swap(await sliced("second", 2, { picture: "picture two" }));
    const now = look();
    expect(now).toMatchObject({
      plate: 2,
      estimateS: 200,
      weightG: 2,
      settings: { layer: "second" },
    });
    expect(readFileSync(now.preview, "utf8")).toBe("picture two");
    expect(readdirSync(jobDir(dir, job.id))).toEqual(["plate.png"]);
    // A file with no picture shows none, not the one before.
    await swap(await sliced("third", 3));
    expect(look()).toMatchObject({ plate: 3, preview: "" });
  });

  test("trays are named the way a person finds them", () => {
    expect(trayLabel(3)).toBe("AMS 1 slot 4");
    expect(trayLabel(4)).toBe("AMS 2 slot 1");
    expect(trayLabel(255)).toBe("the external spool");
  });
});
