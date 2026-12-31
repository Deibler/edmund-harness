/**
 * A household's list, notes and favorites survive a write that was cut off.
 *
 * On 2026-12-25 the disk filled and ended the kitchen host. These files were
 * written in place and read as empty when they did not parse, so the same
 * minute could have emptied one, and the next tick on the page would have
 * saved the empty one for good.
 *
 * Runs against a scratch KITCHEN_DIR.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-statefiles-"));
process.env.KITCHEN_DIR = BASE;
const dir = join(BASE, "tenants", "sf");
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({
    version: 1,
    tenants: { sf: { name: "Test", created: "2026-01-01T00:00:00Z", members: [] } },
  }),
);
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const { listPath, readList, removeFromList } = await import("../src/list.ts");
const { loadProfiles, toggleFavorite } = await import("../src/profile.ts");
const { notePath, readNoteState, requestAnswered } = await import("../src/notelist.ts");

const line = { key: "milk", name: "milk", added: "2026-12-30T00:00:00.000Z" };
const files = {
  list: {
    path: listPath("sf"),
    before: JSON.stringify({ version: 1, entries: [line], removed: [] }),
    save: () => removeFromList("sf", ["milk"]),
    empty: () => readList("sf").entries.length === 0,
  },
  favorites: {
    path: join(dir, "profile.json"),
    before: JSON.stringify({ favorites: { soup: ["Sam"] }, notes: {}, skips: [] }),
    save: () => toggleFavorite("sf", "stew", "Sam"),
    empty: () => Object.keys(loadProfiles("sf").favorites).length === 0,
  },
  "note record": {
    path: notePath("sf"),
    before: JSON.stringify({ written: "v1", requested: "2026-12-30T00:00:00.000Z" }),
    save: () => requestAnswered("sf"),
    empty: () => readNoteState("sf").written === null,
  },
};

for (const [name, f] of Object.entries(files)) {
  describe(`the ${name}`, () => {
    test("is replaced by a save, never emptied first", () => {
      writeFileSync(f.path, f.before);
      linkSync(f.path, `${f.path}.second-name`);
      f.save();
      expect(readFileSync(f.path, "utf8")).not.toBe(f.before);
      expect(readFileSync(`${f.path}.second-name`, "utf8")).toBe(f.before);
    });

    test("cut off, reads as empty and is kept beside itself before anything saves over it", () => {
      const torn = f.before.slice(0, 20);
      writeFileSync(f.path, torn);
      expect(f.empty()).toBe(true);
      f.save();
      const kept = readdirSync(dir).filter((n) =>
        n.startsWith(`${f.path.split("/").pop()}.unreadable-`),
      );
      expect(kept.map((n) => readFileSync(join(dir, n), "utf8"))).toEqual([torn]);
    });
  });
}
