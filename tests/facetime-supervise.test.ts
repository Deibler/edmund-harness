/**
 * How the FaceTime provider keeps its helpers connected.
 *
 * On 2026-12-03 macOS replaced FaceTime's container `tmp` folder, which took
 * the control socket file with it. The supervisor's only remedy was to quit
 * and relaunch FaceTime, every 8 s, synchronously on the daemon's thread:
 * 9,742 relaunches in two stretches and 105 minutes of that thread, ended only
 * by restarting the daemon. Nothing could have dialled in, because nothing
 * listened at the path any more.
 *
 * Nothing native is launched here: the launchers are counters, and a helper
 * is a plain socket connection.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type Socket, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_AFTER_LAUNCHES,
  FaceTimeProvider,
  MAX_RELAUNCH_WAIT_MS,
  relaunchWait,
} from "../src/calls/providers/facetime/provider.ts";

let dir = "";
let provider: FaceTimeProvider | null = null;
const sockets: Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await provider?.stop();
  provider = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

function dial(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path, () => resolve(socket));
    socket.once("error", reject);
    sockets.push(socket);
  });
}

async function setUp(graceMs: number) {
  dir = mkdtempSync(join(tmpdir(), "ft-sup-"));
  const launches = { control: [] as number[], audio: [] as number[], mouth: [] as number[] };
  const alerts: string[] = [];
  const paths = {
    control: join(dir, "c.sock"),
    audio: join(dir, "a.sock"),
    mouth: join(dir, "m.sock"),
  };
  provider = new FaceTimeProvider({
    dylibPath: "/nonexistent",
    audioAppPath: "/nonexistent",
    mouthPath: "/nonexistent",
    audioSocketPath: paths.audio,
    mouthSocketPath: paths.mouth,
    controlSocketPath: paths.control,
    mouthDevice: "Feed",
    micDevice: "Mic",
    sampleRate: 24_000,
    callAudioProcesses: [],
    transcribe: async () => ({ text: "" }),
    turnVerdict: async () => null,
    launchFaceTime: () => void launches.control.push(Date.now()),
    launchAudio: () => void launches.audio.push(Date.now()),
    launchMouth: () => void launches.mouth.push(Date.now()),
    reconnectGraceMs: graceMs,
    superviseEveryMs: 5,
    alert: (message) => void alerts.push(message),
  });
  await provider.start(() => {});
  return { launches, alerts, paths };
}

describe("a socket file that disappears", () => {
  test("is made again, so the helper can dial back in", async () => {
    const { paths } = await setUp(60_000);
    rmSync(paths.control);
    await until(() => existsSync(paths.control));
    expect(existsSync(paths.control)).toBe(true);
    await dial(paths.control);
  });
});

describe("a helper that never connects", () => {
  test("is relaunched with doubling gaps, and the operator is told once", async () => {
    const { launches, alerts } = await setUp(20);
    await until(() => launches.control.length >= ALERT_AFTER_LAUNCHES + 1, 5_000);
    const at = launches.control;
    expect(at.length).toBeGreaterThanOrEqual(ALERT_AFTER_LAUNCHES + 1);
    // 20, 40, 80, 160 … ms apart: each gap is at least the one the backoff names.
    for (let i = 1; i < at.length; i++) {
      expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(20 * 2 ** i - 5);
    }
    const down = alerts.filter((a) => a.includes("control") && a.includes("down"));
    expect(down).toHaveLength(1);
  });

  test("is not launched again while the last launch is still in hand", async () => {
    dir = mkdtempSync(join(tmpdir(), "ft-sup-"));
    let launches = 0;
    let finishLaunch: () => void = () => {};
    provider = new FaceTimeProvider({
      dylibPath: "/nonexistent",
      audioAppPath: "/nonexistent",
      mouthPath: "/nonexistent",
      audioSocketPath: join(dir, "a.sock"),
      mouthSocketPath: join(dir, "m.sock"),
      controlSocketPath: join(dir, "c.sock"),
      mouthDevice: "Feed",
      micDevice: "Mic",
      sampleRate: 24_000,
      callAudioProcesses: [],
      transcribe: async () => ({ text: "" }),
      turnVerdict: async () => null,
      launchFaceTime: () => {
        launches += 1;
        return new Promise<void>((done) => {
          finishLaunch = done;
        });
      },
      launchAudio: () => {},
      launchMouth: () => {},
      reconnectGraceMs: 1,
      superviseEveryMs: 5,
    });
    await provider.start(() => {});
    await until(() => launches > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(launches).toBe(1);
    finishLaunch();
  });

  test("the backoff stops growing at its ceiling", () => {
    expect(relaunchWait(8_000, 0)).toBe(8_000);
    expect(relaunchWait(8_000, 3)).toBe(64_000);
    expect(relaunchWait(8_000, 30)).toBe(MAX_RELAUNCH_WAIT_MS);
  });
});

describe("a helper that comes back", () => {
  test("after the operator was told calls were down, they are told it is back", async () => {
    const { launches, alerts, paths } = await setUp(5);
    await until(() => launches.control.length >= ALERT_AFTER_LAUNCHES, 5_000);
    await dial(paths.control);
    await until(() => alerts.some((a) => a.includes("back")));
    expect(alerts.filter((a) => a.includes("control"))).toEqual([
      expect.stringContaining("down"),
      expect.stringContaining("back"),
    ]);
  });
});
