/** Whose notes a handle opens. A file name keeps only letters and digits, so two addresses can meet in one. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personFilePath } from "../src/model/persona.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "person-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("two addresses that differ only in punctuation have two files", () => {
  const first = personFilePath("sam.reyes@example.com", dir);
  expect(first).toBe(join(dir, "sam-reyes-example-com.md"));
  writeFileSync(first, "# Sam\n\n- **Handle:** sam.reyes@example.com\n");
  expect(personFilePath("Sam.Reyes@example.com", dir)).toBe(first);
  const other = personFilePath("sam_reyes@example.com", dir);
  expect(other).not.toBe(first);
  writeFileSync(other, "# Someone else\n\n- **Handle:** sam_reyes@example.com\n");
  expect(personFilePath("sam_reyes@example.com", dir)).toBe(other);
  expect(personFilePath("sam-reyes@example.com", dir)).not.toBe(other);
});

test("a number, and a file that does not say whose it is, stay as they are", () => {
  expect(personFilePath("+15550100001", dir)).toBe(join(dir, "15550100001.md"));
  writeFileSync(join(dir, "pat-example-com.md"), "# Pat\n");
  expect(personFilePath("pat@example.com", dir)).toBe(join(dir, "pat-example-com.md"));
});
