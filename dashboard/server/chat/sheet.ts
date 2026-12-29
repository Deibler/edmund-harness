import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { SheetPage } from "./types.ts";
import { type Zip, openZip } from "./unzip.ts";

/**
 * A spreadsheet's cells as they read on the page, for a look before it is
 * downloaded. Values only: formulas show what they last came to.
 */

const FILE_BYTES = 25 * 1024 * 1024;
/** Unpacked. Past this it is one to download, not to look through here. */
const PART_BYTES = 16 * 1024 * 1024;
const SHEETS = 12;
const ROWS = 400;
const COLUMNS = 40;
/** Looked at before giving up on finding `SHEETS` that can be read. */
const TRIES = 50;
/** One long text can be in every cell, so the whole answer has a size too. */
const CELL_CHARS = 2_000;
const LOOK_CHARS = 2_000_000;

export const isSheet = (name: string): boolean =>
  [".xlsx", ".xlsm", ".csv", ".tsv"].includes(extname(name).toLowerCase());

/** Null when it cannot be read as one. */
export function readSheet(path: string): SheetPage[] | null {
  if (statSync(path).size > FILE_BYTES) return null;
  const ext = extname(path).toLowerCase();
  const bytes = readFileSync(path);
  if (ext === ".csv" || ext === ".tsv") {
    return bounded([cut("", separated(bytes.toString("utf8"), ext === ".tsv" ? "\t" : ","))]);
  }
  const zip = openZip(bytes, PART_BYTES);
  const pages = zip && workbook(zip);
  return pages && bounded(pages);
}

/** As much of it as `LOOK_CHARS` has room for. */
function bounded(pages: SheetPage[]): SheetPage[] {
  let left = LOOK_CHARS;
  return pages.map((page) => {
    const rows: string[][] = [];
    for (const row of page.rows) {
      const cells = row.map((c) => (c.length > CELL_CHARS ? `${c.slice(0, CELL_CHARS)}…` : c));
      left -= cells.reduce((n, c) => n + c.length, 0);
      if (left < 0) return { ...page, rows, more: true };
      rows.push(cells);
    }
    return { ...page, rows };
  });
}

const cut = (name: string, rows: string[][]): SheetPage => ({
  name,
  rows: rows.slice(0, ROWS).map((r) => r.slice(0, COLUMNS)),
  more: rows.length > ROWS || rows.some((r) => r.length > COLUMNS),
});

/** Comma or tab separated, with quotes doubled inside quotes. */
function separated(text: string, by: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length && rows.length <= ROWS; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') cell += src[++i];
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === by) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      rows.push([...row, cell.replace(/\r$/, "")]);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length > 0) rows.push([...row, cell]);
  return rows;
}

// --- a workbook: XML files in a zip ---

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const plain = (xml: string) =>
  xml.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
const attribute = (tag: string, name: string) =>
  plain(tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? "");
const texts = (xml: string) =>
  [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => plain(m[1]!)).join("");

function workbook(zip: Zip): SheetPage[] | null {
  const book = zip.read("xl/workbook.xml");
  if (!book) return null;
  const targets = new Map(
    [...(zip.read("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\s[^>]*>/g)].map(
      ([tag]) => [attribute(tag, "Id"), attribute(tag, "Target").replace(/^\/?(xl\/)?/, "")],
    ),
  );
  const shared = [
    ...(zip.read("xl/sharedStrings.xml") ?? "").matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g),
  ].map((m) => texts(m[1]!));
  const styles = numberStyles(zip.read("xl/styles.xml") ?? "");
  const from1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(book);
  const pages: SheetPage[] = [];
  let tries = 0;
  for (const [tag] of book.matchAll(/<sheet\s[^>]*>/g)) {
    if (pages.length === SHEETS || tries++ === TRIES) break;
    if (/\bstate="(hidden|veryHidden)"/.test(tag)) continue;
    const xml = zip.read(`xl/${targets.get(attribute(tag, "r:id"))}`);
    if (xml) pages.push(cut(attribute(tag, "name"), cells(xml, shared, styles, from1904)));
  }
  return pages;
}

function cells(xml: string, shared: string[], styles: string[], from1904: boolean): string[][] {
  const rows: string[][] = [];
  for (const [, tag, body] of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const at = Number(attribute(tag!, "r")) || rows.length + 1;
    if (at > ROWS + 1) {
      rows[ROWS] = [];
      break;
    }
    const row: string[] = [];
    for (const [, cell, inner = ""] of (body ?? "").matchAll(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
    )) {
      const column = columnOf(attribute(cell!, "r")) ?? row.length;
      if (column > COLUMNS) break;
      row[column] = cellText(cell!, inner, shared, styles, from1904);
    }
    rows[at - 1] = row;
  }
  return Array.from(rows, (r) => Array.from(r ?? [], (c) => c ?? ""));
}

function cellText(
  tag: string,
  inner: string,
  shared: string[],
  styles: string[],
  from1904: boolean,
): string {
  const value = plain(inner.match(/<v>([^<]*)<\/v>/)?.[1] ?? "");
  switch (attribute(tag, "t")) {
    case "s":
      return shared[Number(value)] ?? "";
    case "inlineStr":
      return texts(inner);
    case "b":
      return value === "1" ? "TRUE" : "FALSE";
    case "":
    case "n":
      return value && shown(Number(value), styles[Number(attribute(tag, "s"))] ?? "", from1904);
    default:
      return value;
  }
}

/** "C7" is column 2. */
function columnOf(ref: string): number | null {
  const letters = ref.match(/^[A-Z]{1,3}/)?.[0];
  if (!letters) return null;
  return [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1;
}

// --- numbers as they are formatted ---

/** The formats a file names by number alone, for the ones seen every day. */
const BUILT_IN: Record<number, string> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  14: "m/d/yyyy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  20: "h:mm",
  22: "m/d/yyyy h:mm",
  44: "$#,##0.00",
};

/** The number format of each cell style, in the order cells refer to them. */
function numberStyles(xml: string): string[] {
  const own = new Map(
    [...xml.matchAll(/<numFmt\s[^>]*>/g)].map(([t]) => [
      Number(attribute(t, "numFmtId")),
      attribute(t, "formatCode"),
    ]),
  );
  const used = xml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/)?.[0] ?? "";
  return [...used.matchAll(/<xf\s[^>]*>/g)].map(([t]) => {
    const id = Number(attribute(t, "numFmtId"));
    return own.get(id) ?? BUILT_IN[id] ?? "";
  });
}

const DAY_MS = 86_400_000;

function shown(n: number, format: string, from1904: boolean): string {
  if (Number.isNaN(n)) return "";
  // What is quoted or in brackets is not part of the pattern, but for a currency's sign.
  const pattern = (format.split(";")[0] ?? "")
    .replace(/\[\$([^\]-]*)[^\]]*\]/g, "$1")
    .replace(/"([^"]*)"/g, (_, s: string) => (/^[$€£¥]$/.test(s) ? s : ""))
    .replace(/\[[^\]]*\]|\\./g, "");
  if (/[dyh]|m{3}/i.test(pattern)) {
    const at = new Date(Math.round((n - (from1904 ? 24_107 : 25_569)) * DAY_MS));
    const date = /[dy]|m{3}/i.test(pattern);
    const clock = /h/i.test(pattern);
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      ...(date ? { dateStyle: "medium" as const } : {}),
      ...(clock ? { timeStyle: "short" as const } : {}),
    }).format(at);
  }
  const places = pattern.match(/\.(0+)/)?.[1]?.length;
  const percent = pattern.includes("%");
  const number = new Intl.NumberFormat("en-US", {
    useGrouping: pattern.includes(","),
    minimumFractionDigits: places ?? 0,
    maximumFractionDigits: places ?? (pattern.includes("0") ? 0 : 10),
  }).format(Math.abs(percent ? n * 100 : n));
  const sign = pattern.match(/[$€£¥]/)?.[0] ?? "";
  return `${n < 0 ? "-" : ""}${sign}${number}${percent ? "%" : ""}`;
}
