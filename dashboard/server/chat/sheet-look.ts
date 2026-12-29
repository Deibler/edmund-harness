import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runCommand, withCpuLimit } from "../../../src/util/run-command.ts";
import { Turns } from "./turns.ts";
import type { SheetPage } from "./types.ts";

/**
 * A spreadsheet is read in a process of its own, with a time limit. The file
 * can come from anyone, a few KB can be made to take hours to read, and the
 * process that serves this site also serves the dashboard and the portal.
 */

const CHILD = fileURLToPath(new URL("./sheet-child.ts", import.meta.url));
const TIMEOUT_MS = 5_000;
const turns = new Turns(2);

/** Null when it cannot be read as one, or not in time. */
export async function lookInSheet(
  sessionKey: string,
  path: string,
  timeoutMs = TIMEOUT_MS,
): Promise<SheetPage[] | null> {
  const { mtimeMs, size } = statSync(path);
  return turns.run(sessionKey, [path, mtimeMs, size].join("\n"), async () => {
    const command = withCpuLimit([process.execPath, CHILD, path], timeoutMs / 1_000);
    const { code, stdout } = await runCommand(command, { timeoutMs });
    return code === 0 ? (JSON.parse(stdout) as SheetPage[] | null) : null;
  });
}
