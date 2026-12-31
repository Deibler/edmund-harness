/**
 * Preloaded into a command: the moment it has started a child, it is sent a
 * SIGTERM, before it can do anything else. The child's pid goes to CHILD_PID_AT.
 */
import { writeFileSync } from "node:fs";

const { spawn } = Bun;
Bun.spawn = ((...args: Parameters<typeof spawn>) => {
  const child = spawn(...args);
  writeFileSync(process.env.CHILD_PID_AT!, String(child.pid));
  process.kill(process.pid, "SIGTERM");
  Bun.sleepSync(50);
  return child;
}) as typeof spawn;
