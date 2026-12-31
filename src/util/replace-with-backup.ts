import { copyFileSync } from "node:fs";
import { atomicWriteFileSync } from "./atomic-write.ts";

/**
 * Replace a file that holds secrets whole or not at all, keeping the old one
 * beside it. Returns where the old one is. The new one is for this account
 * only from its first byte; the copy keeps the permissions of the original.
 *
 * With no copy nothing is written: config.toml, which this is for, is
 * gitignored and in no other place.
 */
export function replaceWithBackup(path: string, text: string): string {
  const backup = `${path}.bak-${Date.now()}`;
  try {
    copyFileSync(path, backup);
  } catch (err) {
    throw new Error(`no backup could be made (${(err as Error).message}); nothing written`);
  }
  atomicWriteFileSync(path, text, { mode: 0o600 });
  return backup;
}
