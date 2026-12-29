/**
 * Where a worker's temporary files go. When `sandbox` is linked to another
 * disk (see boot/storage.ts), that disk is the big one and temporary files
 * belong beside it: on 2026-12-25 the system disk was down to 4 GB, with
 * about 7 GB of it video renders and browser profiles left in /tmp. With no
 * link, or the disk not mounted, the inherited TMPDIR stands.
 */

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;

export function scratchDir(repoRoot: string = REPO_ROOT): string | undefined {
  const sandbox = join(repoRoot, "sandbox");
  try {
    if (!lstatSync(sandbox).isSymbolicLink()) return undefined;
    const dir = join(dirname(realpathSync(sandbox)), "tmp");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}
