/**
 * A worker is started in one turn and kept for the ones after it. Its output
 * was read in the context of the turn that started it, so each later turn's
 * tool calls were on record under that first turn's id: 1,134 of 2,076 from
 * 2026-12-31 to 2027-01-02, and `edmund logs trace` showed a turn without them.
 * Real workers, a stand-in CLI on PATH.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerPool } from "../src/claude/pool.ts";
import { getPool, shutdownWorkerPool } from "../src/claude/warm-pool.ts";
import type { Config } from "../src/config/config.ts";
import { beginTurn, endTurn, withLogContext } from "../src/util/log-context.ts";
import { installLogSink, uninstallLogSink } from "../src/util/log-sink.ts";
import { inNoTime, onItsOwnClock } from "./helpers/clock.ts";
import { standIn } from "./helpers/stand-in.ts";

const SAM = "imessage:dm:+15550100001";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

function logsIn(): (ch: string) => Array<{ msg: string; session?: string; turn?: string }> {
  const dir = mkdtempSync(join(tmpdir(), "worker-log-turn-"));
  installLogSink(dir, "", "daemon.log", { echo: false, instrument: false });
  cleanup.push(() => {
    uninstallLogSink();
    rmSync(dir, { recursive: true, force: true });
  });
  return (ch) =>
    readdirSync(join(dir, ch)).flatMap((f) =>
      readFileSync(join(dir, ch, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
}

function spawnArgs(sessionKey: string) {
  const bin = mkdtempSync(join(tmpdir(), "fake-claude-log-turn-"));
  standIn(join(bin, "claude"), "fake-claude-resume.ts");
  cleanup.push(() => rmSync(bin, { recursive: true, force: true }));
  return {
    argv: ["-p", "--input-format", "stream-json", "--replay-user-messages"],
    env: { ...(process.env as Record<string, string>), PATH: `${bin}:${process.env.PATH}` },
    cwd: bin,
    perTurnIdleMs: 60_000,
    sessionKey,
  };
}

const user = (text: string) =>
  `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

describe("what a warm worker does is on record under the turn it does it in", () => {
  test("each of two turns on one worker has its own result, and what comes between has none", async () => {
    const records = logsIn();
    const pool = new WorkerPool({ maxWorkers: 2, idleEvictMs: 3_600_000, perTurnIdleMs: 60_000 });
    cleanup.push(() => pool.stop());
    const spawn = spawnArgs(SAM);
    const turn = async (id: string) => {
      beginTurn(SAM, id);
      const run = () =>
        pool.run({ sessionKey: SAM, rebindKey: "k", spawn, payload: { stdinPayload: user(id) } });
      expect((await withLogContext({ session: SAM, turn: id }, run)).ok).toBe(true);
      endTurn(SAM, id);
    };
    await turn("model_turn_a");
    await turn("model_turn_b");
    await pool.evict(SAM, "test");

    const model = records("model").filter((r) => r.session === SAM);
    const results = model.filter((r) => r.msg === "result ok");
    expect(results.map((r) => r.turn)).toEqual(["model_turn_a", "model_turn_b"]);
    // It was let go between turns, by nobody's.
    const died = model.filter((r) => r.msg === "worker died");
    expect(died).toHaveLength(1);
    expect(died[0]!.turn).toBeUndefined();
  });

  test(
    "the pool's own lines do not belong to the turn that was the first to need it",
    onItsOwnClock(async () => {
      const records = logsIn();
      await shutdownWorkerPool();
      cleanup.push(() => shutdownWorkerPool());
      const config = {
        claude: {
          pool: { enabled: true, max_workers: 2, idle_evict_ms: 3_600_000 },
          timeout_seconds: 60,
        },
      } as unknown as Config;
      const spawn = spawnArgs(SAM);
      await withLogContext({ session: SAM, turn: "model_turn_a" }, async () => {
        const run = getPool(config)!.run({
          sessionKey: SAM,
          rebindKey: "k",
          spawn,
          payload: { stdinPayload: user("hi") },
        });
        expect((await inNoTime(run)).ok).toBe(true);
      });
      await Bun.sleep(10 * 60_000);
      const totals = records("model").filter((r) => r.msg === "stats (10m)");
      expect(totals).toHaveLength(1);
      expect(totals[0]!.turn).toBeUndefined();
    }),
  );
});
