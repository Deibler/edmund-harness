/**
 * The plan's meter, asked of the CLI itself.
 *
 * A turn's reading comes from its thread's rollout (rollout.ts). A background
 * call's thread is not kept, so it leaves none, and a deployment whose only
 * Codex roles are background ones would never learn how full the plan is.
 * `codex app-server` answers `account/rateLimits/read` without running a
 * turn: 0.7 s and no tokens (measured on CLI 0.179, 2026-12-18). The window
 * and its reset time are the ones the rollout carries, so a mark told from
 * one reading is not told again from the other.
 */

import { spawn } from "node:child_process";
import type { PlanAllowance } from "../spend/ledger.ts";
import { codexExecutable } from "./executable.ts";

/** What `account/rateLimits/read` answered, as a reading, or null. */
export function meterFromAnswer(result: unknown): PlanAllowance | null {
  const primary = (
    result as { rateLimits?: { primary?: { usedPercent?: unknown; resetsAt?: unknown } | null } }
  )?.rateLimits?.primary;
  if (typeof primary?.usedPercent !== "number") return null;
  return {
    usedPercent: primary.usedPercent,
    resetsAtMs: typeof primary.resetsAt === "number" ? primary.resetsAt * 1000 : null,
  };
}

/**
 * Ask the CLI how full the plan is. Null when it cannot say: no CLI, not
 * signed in to a plan, no answer in time. Never throws.
 */
export function readCodexMeter(
  opts: { command?: string[]; timeoutMs?: number } = {},
): Promise<PlanAllowance | null> {
  return new Promise((resolve) => {
    let done = false;
    let child: ReturnType<typeof spawn> | null = null;
    const finish = (reading: PlanAllowance | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // It serves until its input ends; nothing more is asked of it.
      child?.stdin?.end();
      child?.kill();
      resolve(reading);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 10_000);
    try {
      const [command, ...args] = opts.command ?? [codexExecutable(), "app-server"];
      child = spawn(command as string, args, { stdio: ["pipe", "pipe", "ignore"] });
      const say = (message: object) => child?.stdin?.write(`${JSON.stringify(message)}\n`);
      let buffered = "";
      child.stdout?.on("data", (chunk) => {
        buffered += chunk;
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          let message: { id?: unknown; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.id === 1) {
            if (message.error) return finish(null);
            say({ method: "initialized" });
            say({ id: 2, method: "account/rateLimits/read" });
          } else if (message.id === 2) {
            return finish(meterFromAnswer(message.result));
          }
        }
      });
      child.on("error", () => finish(null));
      child.on("close", () => finish(null));
      child.stdin?.on("error", () => finish(null));
      say({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "edmund-harness", title: "edmund-harness", version: "1" },
          capabilities: null,
        },
      });
    } catch {
      finish(null);
    }
  });
}
