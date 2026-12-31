/**
 * A program that stands in for another one, such as `claude`: a file at `path`
 * that runs the fixture. Bun is named on its first line instead of started from
 * a shell script, so that scripts/test-cache can see what it reads.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function standIn(path: string, fixture: string): string {
  const at = join(import.meta.dir, "..", "fixtures", fixture);
  writeFileSync(path, `#!${process.execPath}\nimport ${JSON.stringify(at)};\n`, { mode: 0o755 });
  return path;
}
