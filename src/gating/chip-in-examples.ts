import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../util/log.ts";

/**
 * What people in a group said they would have wanted from him at past moments,
 * shown to him when he may join in there. `scripts/chip-in-tune.ts` writes them
 * from the answers given in its pages. A group is only ever shown its own: the
 * words around each line are that group's conversation.
 */
export type ChipInExample = {
  row: number;
  ms: number;
  /** The last few messages, as "Name: text". */
  before: string[];
  /** The line they picked or wrote. Null: they wanted nothing said. */
  line: string | null;
};

const LINES = 8;
const NOTHINGS = 2;
/** One from the same conversation would hand him the answer. */
const APART_MS = 24 * 60 * 60_000;

const examplesPath = (dataDir: string) => join(dataDir, "state", "chip-in-examples.json");

export function writeChipInExamples(
  dataDir: string,
  byChat: Record<string, ChipInExample[]>,
): string {
  const path = examplesPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(byChat, null, 1));
  return path;
}

/** Orders examples differently for each moment, and the same way each time for one. */
const mixed = (row: number, moment: number) => {
  let h = (row ^ Math.imul(moment, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};

/** A few of this group's examples for this moment, one to a line. Empty when it has none. */
export function chipInExamples(
  dataDir: string,
  chatGuid: string,
  at: { row: number; ms: number },
): string[] {
  const path = examplesPath(dataDir);
  if (!existsSync(path)) return [];
  let all: ChipInExample[];
  try {
    const byChat = JSON.parse(readFileSync(path, "utf8")) as Record<string, ChipInExample[]>;
    all = Object.hasOwn(byChat, chatGuid) ? byChat[chatGuid]! : [];
  } catch (err) {
    log.warn("chip-in", "examples unreadable; going without", { err: (err as Error).message });
    return [];
  }
  const order = all
    .filter((e) => Math.abs(e.ms - at.ms) > APART_MS)
    .sort((a, b) => mixed(a.row, at.row) - mixed(b.row, at.row));
  return [
    ...order.filter((e) => e.line !== null).slice(0, LINES),
    ...order.filter((e) => e.line === null).slice(0, NOTHINGS),
  ]
    .sort((a, b) => mixed(b.row, at.row) - mixed(a.row, at.row))
    .map((e) => `${e.before.join(" / ")} => ${e.line === null ? "(nothing)" : e.line}`);
}
