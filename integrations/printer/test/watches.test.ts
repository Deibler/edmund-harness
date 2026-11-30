import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trayFingerprint } from "../src/filament.ts";
import { loadErrorDb } from "../src/hms.ts";
import { type PrinterState, normalize } from "../src/report.ts";
import { PrinterStore, type Watch } from "../src/store.ts";
import { allTrays, errorKeys, evaluateWatch, formatMinutes, statusLine } from "../src/watches.ts";

const db = loadErrorDb();
const st = (patch: Record<string, unknown>): PrinterState =>
  normalize({
    command: "push_status",
    gcode_state: "RUNNING",
    mc_percent: 10,
    layer_num: 5,
    total_layer_num: 100,
    mc_remaining_time: 90,
    subtask_name: "Dragon",
    hms: [],
    print_error: 0,
    ams: {
      ams: [
        {
          id: "0",
          tray: [
            { id: "0", state: 11, tray_type: "PLA", tray_color: "FFFFFFFF" },
            { id: "1", state: 10 },
          ],
        },
      ],
    },
    ...patch,
  });

const watch = (w: Partial<Watch>): Watch => ({
  id: 1,
  sessionKey: "s",
  kind: "progress",
  threshold: null,
  slot: null,
  note: "",
  jobId: null,
  printKey: "",
  createdMs: 0,
  firedMs: null,
  repeat: false,
  active: true,
  auto: false,
  baseline: "",
  ...w,
});
const ctx = (printKey = "P1", traysStable = true) => ({ printKey, traysStable, db });

describe("wake-ups", () => {
  test("progress fires at its percent on its own print, not on another", () => {
    const w = watch({ kind: "progress", threshold: 50, printKey: "P1" });
    expect(evaluateWatch(w, null, st({ mc_percent: 49 }), ctx())).toBeNull();
    expect(evaluateWatch(w, null, st({ mc_percent: 50 }), ctx())).toContain("50%");
    expect(evaluateWatch(w, null, st({ mc_percent: 80 }), ctx("P2"))).toBeNull();
    expect(evaluateWatch(w, null, st({ mc_percent: 80, gcode_state: "FINISH" }), ctx())).toBeNull();
  });

  test("layer fires at its layer", () => {
    const w = watch({ kind: "layer", threshold: 30 });
    expect(evaluateWatch(w, null, st({ layer_num: 29 }), ctx())).toBeNull();
    expect(evaluateWatch(w, null, st({ layer_num: 30 }), ctx())).toContain("layer 30 of 100");
  });

  test("finish fires on the edge into FINISH or FAILED, not on a printer sitting finished", () => {
    const w = watch({ kind: "finish", printKey: "P1" });
    expect(evaluateWatch(w, st({}), st({ gcode_state: "FINISH" }), ctx())).toBe(
      "the print finished",
    );
    expect(evaluateWatch(w, st({}), st({ gcode_state: "FAILED" }), ctx())).toContain(
      "stopped before finishing",
    );
    expect(
      evaluateWatch(w, st({ gcode_state: "FINISH" }), st({ gcode_state: "FINISH" }), ctx()),
    ).toBeNull();
    expect(evaluateWatch(w, st({}), st({ gcode_state: "FINISH" }), ctx("P2"))).toBeNull();
  });

  test("state fires on any change", () => {
    const w = watch({ kind: "state", repeat: true });
    expect(evaluateWatch(w, st({}), st({ gcode_state: "PAUSE" }), ctx())).toContain(
      "printing to paused",
    );
    expect(evaluateWatch(w, st({}), st({}), ctx())).toBeNull();
  });

  test("state and error watches tied to a print speak only for that print", () => {
    // Every start sets these; they used to fire for every later print too.
    const state = watch({ kind: "state", repeat: true, auto: true, printKey: "P1" });
    const error = watch({ kind: "error", repeat: true, auto: true, printKey: "P1" });
    const err = { attr: 0x05000200, code: 0x0003000a };
    expect(evaluateWatch(state, st({}), st({ gcode_state: "PAUSE" }), ctx())).toContain(
      "printing to paused",
    );
    expect(evaluateWatch(error, st({}), st({ hms: [err] }), ctx())).not.toBeNull();
    // Idle afterwards, and the next print.
    expect(evaluateWatch(error, st({}), st({ hms: [err] }), ctx(""))).toBeNull();
    expect(evaluateWatch(state, st({}), st({ gcode_state: "PAUSE" }), ctx("P2"))).toBeNull();
    // One set by hand with no print covers every print.
    const any = watch({ kind: "state", repeat: true });
    expect(evaluateWatch(any, st({}), st({ gcode_state: "FINISH" }), ctx("P2"))).not.toBeNull();
  });

  // A start used to set three wake-ups that all fired when a print stopped:
  // the state changed, the print "finished", an error appeared. The runtime
  // tells a followed print's end itself, once, with the reason.
  test("the wake-ups a start sets leave the end of the print to the runtime's one report", () => {
    const state = watch({ kind: "state", repeat: true, auto: true, printKey: "P1" });
    const error = watch({ kind: "error", repeat: true, auto: true, printKey: "P1" });
    const finish = watch({ kind: "finish", auto: true, printKey: "P1" });
    const running = st({});
    for (const end of ["FINISH", "FAILED"]) {
      expect(evaluateWatch(state, running, st({ gcode_state: end }), ctx())).toBeNull();
      expect(evaluateWatch(finish, running, st({ gcode_state: end }), ctx())).toBeNull();
    }
    // The reason arrives after the stop, as a print error on a printer that is no longer printing.
    const stopped = st({ gcode_state: "FAILED" });
    const named = st({ gcode_state: "FAILED", print_error: 0x0300400c });
    expect(evaluateWatch(error, stopped, named, ctx())).toBeNull();
    // Getting going is not news either.
    expect(evaluateWatch(state, st({ gcode_state: "PREPARE" }), running, ctx())).toBeNull();
    // Pauses and resumes are, and so is an error while it runs.
    expect(evaluateWatch(state, running, st({ gcode_state: "PAUSE" }), ctx())).toContain("paused");
    expect(evaluateWatch(state, st({ gcode_state: "PAUSE" }), running, ctx())).toContain(
      "paused to printing",
    );
    expect(evaluateWatch(error, running, st({ print_error: 0x07008003 }), ctx())).not.toBeNull();
    // Wake-ups someone asked for by hand keep their meaning: every end, every error.
    const asked = watch({ kind: "finish", printKey: "P1" });
    expect(evaluateWatch(asked, running, st({ gcode_state: "FAILED" }), ctx())).toContain(
      "stopped before finishing",
    );
    const anyError = watch({ kind: "error", repeat: true });
    expect(evaluateWatch(anyError, stopped, named, ctx())).toContain("The task was canceled");
  });

  test("a new print retires the watches bound to earlier ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "printer-watches-"));
    const store = new PrinterStore(dir);
    try {
      const old = ["state", "error", "finish"].map(
        (kind) =>
          store.addWatch({
            sessionKey: "s",
            kind: kind as Watch["kind"],
            printKey: "P1",
            auto: true,
            repeat: kind !== "finish",
          }).id,
      );
      const mine = store.addWatch({
        sessionKey: "s",
        kind: "state",
        printKey: "P2",
        auto: true,
        repeat: true,
      }).id;
      const unbound = store.addWatch({ sessionKey: "s", kind: "error", repeat: true }).id;
      store.retireEarlierPrintWatches("P2");
      const active = store.activeWatches().map((w) => w.id);
      expect(active).toEqual([mine, unbound]);
      expect(old.some((id) => active.includes(id))).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("error fires on a new code only, in Bambu's words", () => {
    const w = watch({ kind: "error", repeat: true });
    const err = { attr: 0x03000000, code: 0x00030001 };
    expect(evaluateWatch(w, st({}), st({ hms: [err] }), ctx())).toContain("0300_0000_0003_0001");
    expect(evaluateWatch(w, st({ hms: [err] }), st({ hms: [err] }), ctx())).toBeNull();
    expect(evaluateWatch(w, st({}), st({ print_error: 0x0300400c }), ctx())).toContain(
      "The task was canceled.",
    );
  });

  // The first report after a restart has no earlier report to compare with.
  // Every standing error used to read as new, so each restart during a print
  // woke that print's conversation about an error it already knew of.
  test("after a restart, an error the watch had already seen is not new, and one it had not seen is", () => {
    const known = { attr: 0x05000200, code: 0x0003000a };
    const other = { attr: 0x03000000, code: 0x00030001 };
    const standing = st({ hms: [known] });
    const seen = watch({ kind: "error", repeat: true, baseline: errorKeys(standing) });
    expect(evaluateWatch(seen, null, standing, ctx())).toBeNull();
    const more = evaluateWatch(seen, null, st({ hms: [known, other] }), ctx());
    expect(more).toContain("0300_0000_0003_0001");
    expect(more).not.toContain("0500_0200_0003_000A");
    // A watch that has seen nothing takes whatever is there as new.
    expect(evaluateWatch(watch({ kind: "error", repeat: true }), null, standing, ctx())).toContain(
      "0500_0200_0003_000A",
    );
    // A print error is remembered the same way.
    const failed = st({ print_error: 0x0300400c });
    const sawIt = watch({ kind: "error", repeat: true, baseline: errorKeys(failed) });
    expect(evaluateWatch(sawIt, null, failed, ctx())).toBeNull();
    // With an earlier report in hand, that report is the comparison, not the memory.
    expect(evaluateWatch(seen, st({}), standing, ctx())).toContain("0500_0200_0003_000A");
  });

  // The first start with a first-layer look set none: the printer was still
  // reporting layer 326 of the print before while it got ready.
  test("a layer wake-up waits for the print to be running: a print getting ready shows the last one's layers", () => {
    const first = watch({ kind: "layer", threshold: 2, auto: true, printKey: "P1" });
    const gettingReady = st({ gcode_state: "PREPARE", layer_num: 326, total_layer_num: 326 });
    expect(evaluateWatch(first, null, gettingReady, ctx())).toBeNull();
    expect(evaluateWatch(first, gettingReady, st({ layer_num: 1 }), ctx())).toBeNull();
    expect(evaluateWatch(first, st({ layer_num: 1 }), st({ layer_num: 2 }), ctx())).toContain(
      "layer 2 of 100",
    );
  });

  test("filament fires when the AMS has settled on something new", () => {
    const before = st({});
    const after = st({
      ams: {
        ams: [
          {
            id: "0",
            tray: [
              { id: "0", state: 11, tray_type: "PLA", tray_color: "FFFFFFFF" },
              { id: "1", state: 11, tray_type: "PLA", tray_color: "C12E1FFF" },
            ],
          },
        ],
      },
    });
    const w = watch({ kind: "filament", baseline: trayFingerprint(allTrays(before)) });
    expect(evaluateWatch(w, before, after, ctx("", false))).toBeNull();
    expect(evaluateWatch(w, before, after, ctx("", true))).toContain("AMS 1 slot 2 red PLA");
    expect(evaluateWatch(w, before, before, ctx("", true))).toBeNull();
    const slot0 = watch({
      kind: "filament",
      slot: 0,
      baseline: trayFingerprint(allTrays(before), [0]),
    });
    expect(evaluateWatch(slot0, before, after, ctx("", true))).toBeNull();
  });

  test("status lines read like a person wrote them", () => {
    expect(statusLine(st({ mc_percent: 42, mc_remaining_time: 74 }))).toBe(
      '"Dragon" printing, 42%, layer 5/100, 1 h 14 min left',
    );
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(120)).toBe("2 h");
  });
});
