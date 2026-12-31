/**
 * bun test preload (wired via bunfig.toml). Points what a test writes at a
 * temp folder: sandboxes, because ghost tests once wrote 543 fake decision
 * rows into production telemetry, and logs, because the runners that tests
 * start took the live folder for theirs, and a failure made up for a test
 * stood in the live error log (2026-12-31).
 */
import { setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "edmund-test-"));
process.env.EDMUND_SANDBOX_ROOT = join(scratch, "sandbox");
process.env.EDMUND_LOGS_DIR = join(scratch, "logs");
mkdirSync(process.env.EDMUND_SANDBOX_ROOT);
mkdirSync(process.env.EDMUND_LOGS_DIR);
// Python writes what it compiled beside the source, for the next test to find.
process.env.PYTHONDONTWRITEBYTECODE = "1";
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

// Bun's own limit is 5 s. A test that takes 0.1 s here took 5.3 s on a CI
// runner whose disk stopped for a moment (2026-12-31), and one with three pages
// to check in Chrome took 17 s there, and over 60 with its processes stopped
// now and then. One limit for every test, long enough that only a broken one
// reaches it. It holds for every file with --parallel, as all the scripts run
// them; without it, for the first only.
setDefaultTimeout(180_000);
