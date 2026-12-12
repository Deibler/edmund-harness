/**
 * `bin/edmund-remote` runs the CLI on the harness Mac over ssh. ssh joins its
 * arguments into one string for the far shell, so each argument has to be
 * quoted to arrive as typed. A stand-in `ssh` here runs that string in zsh,
 * the macOS login shell, with a stand-in `edmund` that reports what it got.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "bin", "edmund-remote");
const home = mkdtempSync(join(tmpdir(), "edmund-remote-"));
const fakes = join(home, "bin");
const sshLog = join(home, "ssh-args");
mkdirSync(fakes);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const fake = (name: string, body: string) => {
  writeFileSync(join(fakes, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(fakes, name), 0o755);
};
fake("ssh", `printf '%s\\n' "$@" > "${sshLog}"\nexec zsh -c "\${@: -1}"`);
fake("edmund", `for a in "$@"; do printf '%s\\0' "$a"; done`);

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(script, args, {
    env: { PATH: `${fakes}:/usr/bin:/bin`, HOME: home, EDMUND_HOST: "harness-mac", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = r.stdout.toString();
  return {
    status: r.status,
    stderr: r.stderr.toString(),
    args: out === "" ? [] : out.split("\0").slice(0, -1),
    ssh: r.status === 2 ? [] : readFileSync(sshLog, "utf8").trim().split("\n"),
  };
}

describe("edmund-remote", () => {
  test("every argument reaches the far edmund as typed", () => {
    const args = ["logs", "--grep", "a b", "it's", "$HOME", "*", "x;y", "`id`", "", "é", "-n", "5"];
    expect(run(args).args).toEqual(args);
  });

  test("no arguments arrive as no arguments, not one empty one", () => {
    const r = run([]);
    expect(r.status).toBe(0);
    expect(r.args).toEqual([]);
  });

  test("the host comes from EDMUND_HOST, else ~/.config/edmund/host", () => {
    expect(run(["status"]).ssh).toContain("harness-mac");
    mkdirSync(join(home, ".config", "edmund"), { recursive: true });
    writeFileSync(join(home, ".config", "edmund", "host"), "mini.local\n");
    expect(run(["status"], { EDMUND_HOST: "" }).ssh).toContain("mini.local");
    rmSync(join(home, ".config"), { recursive: true });
  });

  test("with no host it says what to set and exits 2", () => {
    const r = run(["status"], { EDMUND_HOST: "" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("~/.config/edmund/host");
  });

  test("off a terminal it asks for no tty and turns colour off", () => {
    const r = run(["status"]);
    expect(r.ssh[0]).toBe("-T");
    expect(r.ssh.at(-1)).toContain("NO_COLOR=1");
    expect(run(["status"], { FORCE_COLOR: "1" }).ssh.at(-1)).toContain("FORCE_COLOR=1");
  });
});
