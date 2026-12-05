/**
 * Run by tests/log-instrument.test.ts in a process of its own, since the
 * hooks replace process-wide functions: installs them, listens for
 * synchronous spawns, makes one of each kind, and prints what it heard.
 */
import { spawnSync } from "node:child_process";
import { instrumentProcess, onSyncSpawn } from "../../src/util/log-instrument.ts";

instrumentProcess(() => {});
const heard: { command: string; ms: number }[] = [];
const off = onSyncSpawn((command, ms) => heard.push({ command, ms }));
spawnSync("/usr/bin/true");
Bun.spawnSync(["/bin/sleep", "0.05"]);
off();
Bun.spawnSync(["/usr/bin/true"]);
console.log(JSON.stringify(heard));
