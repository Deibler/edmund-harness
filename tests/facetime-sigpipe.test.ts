/**
 * A helper that writes to a daemon that has just hung up must live.
 *
 * On 2026-12-05 FaceTime ended 28 ms after the daemon began shutting down,
 * with no line of its own: the control helper injected into it wrote to the
 * closed socket, and SIGPIPE's default action ends the process. The next
 * daemon had to launch FaceTime again. The call-audio helper died the same
 * way at every stop. Both dial with SO_NOSIGPIPE now, so the write fails with
 * EPIPE instead.
 *
 * Each stand-in is compiled from the helper's own dial code, connects to a
 * socket here that hangs up, and then writes, as a reply in flight would.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/util/run-command.ts";

const REPO = join(import.meta.dir, "..");
const FIXTURE = join(import.meta.dir, "fixtures", "sigpipe-standin");
const dir = mkdtempSync(join(tmpdir(), "sigpipe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A daemon that takes the connection, sends a request, and hangs up. */
async function hangingUp(name: string): Promise<{ path: string; server: Server }> {
  const path = join(dir, `${name}.sock`);
  const server = createServer((socket) => {
    socket.write('{"id":"1","method":"status"}\n');
    setTimeout(() => socket.destroy(), 50);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, server };
}

async function survives(
  binary: string,
  name: string,
): Promise<{ out: string; signal: string | null }> {
  const { path, server } = await hangingUp(name);
  const child = Bun.spawn([binary, path], { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(child.stdout).text()).trim();
  await child.exited;
  server.close();
  return { out, signal: child.signalCode };
}

describe("a helper whose daemon hangs up", () => {
  test("FaceTime's control helper gets EPIPE, not SIGPIPE", async () => {
    const binary = join(dir, "control-standin");
    const built = await runCommand(["clang", "-O2", "-o", binary, join(FIXTURE, "standin.c")]);
    expect(built.stderr).toBe("");
    expect(await survives(binary, "control")).toEqual({ out: "EPIPE", signal: null });
  });

  test("the call-audio helper and the mouth get EPIPE, not SIGPIPE", async () => {
    const binary = join(dir, "wire-standin");
    const built = await runCommand([
      "swiftc",
      "-O",
      "-swift-version",
      "5",
      "-o",
      binary,
      join(REPO, "native", "facetime", "audio", "Wire.swift"),
      join(FIXTURE, "main.swift"),
    ]);
    expect(built.code).toBe(0);
    expect(await survives(binary, "wire")).toEqual({ out: "EPIPE", signal: null });
  }, 120_000);
});
