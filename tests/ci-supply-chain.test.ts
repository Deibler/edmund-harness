/** What stands between a bad package and the build: CI's own rights, its installs, and the audit. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
type Step = { run?: string; "working-directory"?: string };
type Job = { "runs-on": string; permissions?: unknown; steps: Step[] };
const ci = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
  permissions?: unknown;
  jobs: Record<string, Job>;
};
const jobs = Object.values(ci.jobs);

describe("CI", () => {
  test("can read the code and nothing else", () => {
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(jobs.filter((j) => j.permissions !== undefined)).toEqual([]);
  });

  test("runs no package's install script, but for the bridge's on the Mac", () => {
    const installs = jobs.flatMap((j) =>
      j.steps
        .filter((s) => s.run?.includes("bun install"))
        .map((s) => ({ run: s.run!, onMac: j["runs-on"].startsWith("macos"), ...s })),
    );
    expect(installs.length).toBeGreaterThanOrEqual(7);
    for (const s of installs) expect(s.run).toContain("--frozen-lockfile");
    const scripted = installs.filter((s) => !s.run.includes("--ignore-scripts"));
    expect(scripted.map((s) => [s.onMac, s["working-directory"]])).toEqual([[true, undefined]]);
  });

  test("audits every lockfile there is", () => {
    const audited = ci.jobs
      .audit!.steps.filter((s) => /audit/.test(s.run ?? ""))
      .map((s) => s["working-directory"] ?? "edmund-harness");
    const fronts = readdirSync(join(root, "dashboard")).filter((d) =>
      existsSync(join(root, "dashboard", d, "bun.lock")),
    );
    expect(fronts.length).toBeGreaterThanOrEqual(3);
    expect(audited.sort()).toEqual(
      ["edmund-harness", ...fronts.map((d) => `edmund-harness/dashboard/${d}`)].sort(),
    );
  });
});

describe("the audit", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "edmund-audit-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Run it on a report of our own, in place of the registry's. */
  async function audit(id: string, severity = "high") {
    const url = `https://github.com/advisories/${id}`;
    const report = { "react-router": [{ severity, title: "t", url, vulnerable_versions: "*" }] };
    await Bun.write(join(dir, "bun"), `#!/bin/sh\necho '${JSON.stringify(report)}'\n`);
    chmodSync(join(dir, "bun"), 0o755);
    const run = Bun.spawnSync([process.execPath, join(root, "scripts/audit.ts"), "--level=high"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    return { code: run.exitCode, said: `${run.stdout}${run.stderr}` };
  }

  test("lets an accepted advisory through, with its reason", async () => {
    const { code, said } = await audit("GHSA-x8j4-g9rr-8j87");
    expect(said).toContain("accepted: 2026-12-23");
    expect(code).toBe(0);
  });

  test("fails on another one in the same package", async () => {
    for (const severity of ["high", "critical"]) {
      const { code, said } = await audit("GHSA-0000-0000-0000", severity);
      expect(said).toContain("GHSA-0000-0000-0000");
      expect(code).toBe(1);
    }
    expect((await audit("GHSA-0000-0000-0000", "moderate")).code).toBe(0);
  });
});
