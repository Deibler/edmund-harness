import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAD_CHECK, designCheck, readDesignCheck } from "../src/designcheck.ts";

/**
 * Every slice has the model itself checked. The checker is a separate
 * program in the shared CAD environment; here its answer is read, and its
 * absence, silence and slowness are each survived, because a slice must
 * never fail for want of a check.
 */

const dir = mkdtempSync(join(tmpdir(), "printer-designcheck-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLEAN = `cad_check: PASS  (0 fail, 0 warn, 11 pass)
  part_1: 20 x 20 x 20 mm, 8.0 cm3, 100 layers of 0.2 mm
  PASS  watertight   1 part(s), 1 bodies, 12 triangles, closed
  PASS  thin_walls   no wall under 0.8 mm
  views: /x/views.png
  took 0.4 s`;
const FLAGGED = `cad_check: FAIL  (1 fail, 2 warn, 8 pass)
  hook: 16 x 22 x 40 mm, 4.1 cm3, 200 layers of 0.2 mm
  PASS  watertight   1 part(s), 1 bodies, closed
  FAIL  overhangs    288 mm2 steeper than 60 degrees with nothing under it, at z = 8.0: turn it or add a chamfer
  WARN  thin_walls   a wall 0.6 mm thick near (4, 2, 30): one line, it will snap
  WARN  first_layer  64 mm2 on the plate under a part 40 mm tall: add a brim
  views: /x/views.png
  flags: /x/flags.png
  took 2.1 s`;

/** A stand-in checker: a script that says what a test wants said. */
function fake(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

describe("reading the checker's answer", () => {
  test("a clean model is one line, and no picture is pushed at the model", () => {
    const r = readDesignCheck(CLEAN, dir);
    expect(r).toMatchObject({ ran: true, fail: 0, warn: 0, flags: null });
    expect(r.text).toStartWith("Design check: all 11 checks pass");
    expect(r.text.split("\n")).toHaveLength(1);
  });

  test("what needs a decision is kept, what passed is counted, and a FAIL is said to be one", () => {
    writeFileSync(join(dir, "flags.png"), "png");
    writeFileSync(join(dir, "views.png"), "png");
    const r = readDesignCheck(FLAGGED, dir);
    expect(r).toMatchObject({ ran: true, fail: 1, warn: 2, flags: join(dir, "flags.png") });
    expect(r.text).toContain("Design check: 1 FAIL, 2 WARN, 8 pass.");
    expect(r.text).toContain("FAIL  overhangs    288 mm2 steeper than 60 degrees");
    expect(r.text).toContain("WARN  thin_walls");
    expect(r.text).toContain("WARN  first_layer");
    expect(r.text).not.toContain("PASS  watertight");
    expect(r.text).toContain("A FAIL will not print as drawn");
    expect(r.text).toContain(join(dir, "views.png"));
  });

  test("warnings alone are not called failures", () => {
    const r = readDesignCheck(
      FLAGGED.replace("1 fail", "0 fail").replace(/^ {2}FAIL.*\n/m, ""),
      dir,
    );
    expect(r.fail).toBe(0);
    expect(r.text).not.toContain("will not print as drawn");
    expect(r.text).toContain("A WARN is a decision");
  });

  test("an answer that is not the checker's is not passed off as a pass", () => {
    const r = readDesignCheck("Traceback (most recent call last):\n  boom", dir);
    expect(r.ran).toBe(false);
    expect(r.text).toContain("could not be read");
    expect(r.text).toContain("was not measured");
  });
});

describe("running it", () => {
  test("it is given the sliced file, where to draw, and the plate", async () => {
    const bin = fake(
      "echo-args",
      `echo "cad_check: PASS  (0 fail, 0 warn, 3 pass)"; echo "  args: $*"`,
    );
    const out = join(dir, "out-args");
    const r = await designCheck("/prints/cube.gcode.3mf", out, { bin, plate: 2 });
    expect(r.ran).toBe(true);
    expect(r.text).toContain("all 3 checks pass");
    expect(existsSync(out)).toBe(true);
  });

  test("not installed, silent or too slow: the slice still comes back, saying the model was not measured", async () => {
    const missing = await designCheck("/x.3mf", join(dir, "o1"), {
      bin: join(dir, "no-such-checker"),
    });
    expect(missing).toMatchObject({ ran: false, fail: 0, warn: 0, flags: null });
    expect(missing.text).toContain("not installed");
    const silent = await designCheck("/x.3mf", join(dir, "o2"), {
      bin: fake("silent", "echo 'no module named trimesh' >&2; exit 3"),
    });
    expect(silent.ran).toBe(false);
    expect(silent.text).toContain("could not run (no module named trimesh)");
    const started = Date.now();
    const slow = await designCheck("/x.3mf", join(dir, "o3"), {
      bin: fake("slow", "sleep 20"),
      timeoutMs: 300,
    });
    expect(slow.ran).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // The real checker, where the shared CAD environment is installed.
  test.skipIf(!existsSync(CAD_CHECK))(
    "the real checker reads a real model and draws it",
    async () => {
      const stl = join(dir, "fin.stl");
      // A 20 mm cube with a fin 0.3 mm thick standing on top: too thin to print.
      const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
        const v = [
          [x0, y0, z0],
          [x1, y0, z0],
          [x1, y1, z0],
          [x0, y1, z0],
          [x0, y0, z1],
          [x1, y0, z1],
          [x1, y1, z1],
          [x0, y1, z1],
        ];
        const f = [
          [0, 2, 1],
          [0, 3, 2],
          [4, 5, 6],
          [4, 6, 7],
          [0, 1, 5],
          [0, 5, 4],
          [1, 2, 6],
          [1, 6, 5],
          [2, 3, 7],
          [2, 7, 6],
          [3, 0, 4],
          [3, 4, 7],
        ];
        return f
          .map(
            (t) =>
              `facet normal 0 0 0\nouter loop\n${t.map((i) => `vertex ${v[i]!.join(" ")}`).join("\n")}\nendloop\nendfacet`,
          )
          .join("\n");
      };
      writeFileSync(
        stl,
        `solid s\n${box(0, 0, 0, 20, 20, 20)}\n${box(5, 9.85, 20, 15, 10.15, 30)}\nendsolid s\n`,
      );
      const out = join(dir, "real");
      const r = await designCheck(stl, out);
      expect(r.ran).toBe(true);
      expect(r.fail + r.warn).toBeGreaterThan(0);
      expect(r.text).toMatch(/(FAIL|WARN) {2}thin_walls/);
      expect(r.flags && existsSync(r.flags)).toBe(true);
    },
    120_000,
  );
});
