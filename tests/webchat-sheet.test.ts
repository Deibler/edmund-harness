/** A look inside a spreadsheet before it is downloaded: values as they read, and nothing that can hurt. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookInSheet } from "../dashboard/server/chat/sheet-look.ts";
import { readSheet } from "../dashboard/server/chat/sheet.ts";
import { openZip } from "../dashboard/server/chat/unzip.ts";
import { workbook, zip } from "./helpers/workbook.ts";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-sheet-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const read = (name: string, content: string | Buffer) => {
  writeFileSync(join(dir, name), content);
  return readSheet(join(dir, name));
};

/** A workbook written by hand, for what the helper does not make. */
const book = (sheets: string, sheet: string, more: Record<string, string> = {}) =>
  zip({
    "xl/workbook.xml": `<workbook><sheets>${sheets}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Id="r1" Target="worksheets/one.xml"/><Relationship Id="r2" Target="/xl/worksheets/two.xml"/></Relationships>',
    "xl/worksheets/one.xml": `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
    "xl/worksheets/two.xml":
      '<worksheet><sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData></worksheet>',
    ...more,
  });
const ONE = '<sheet name="One" r:id="r1"/>';

describe("an Excel file", () => {
  test("is read sheet by sheet", () => {
    const pages = read(
      "a.xlsx",
      workbook({
        "Q&A": [
          ["Item", "Each"],
          ["Nails", 4.5],
        ],
        Two: [[1]],
      }),
    );
    expect(pages).toEqual([
      {
        name: "Q&A",
        rows: [
          ["Item", "Each"],
          ["Nails", "4.5"],
        ],
        more: false,
      },
      { name: "Two", rows: [["1"]], more: false },
    ]);
  });

  test("shows numbers the way the sheet does", () => {
    const formats = ["$#,##0.00", "0%", "m/d/yyyy", "[$€-407]#,##0", "0.0"];
    const styles = `<styleSheet><numFmts>${formats
      .map((f, i) => `<numFmt numFmtId="${200 + i}" formatCode="${f}"/>`)
      .join("")}</numFmts><cellXfs>${formats
      .map((_, i) => `<xf numFmtId="${200 + i}"/>`)
      .join("")}</cellXfs></styleSheet>`;
    const values = [-1234.5, 0.25, 46_000, 1999.6, 2];
    const row = values.map((v, i) => `<c s="${i}"><v>${v}</v></c>`).join("");
    const pages = read("b.xlsx", book(ONE, `<row r="1">${row}</row>`, { "xl/styles.xml": styles }));
    expect(pages![0]!.rows).toEqual([["-$1,234.50", "25%", "Dec 9, 2025", "€2,000", "2.0"]]);
  });

  test("keeps empty rows and columns where they are, and leaves out hidden sheets", () => {
    const cells = '<row r="3"><c r="C3" t="b"><v>1</v></c></row>';
    const sheets = `<sheet name="Workings" state="hidden" r:id="r2"/>${ONE}`;
    expect(read("c.xlsx", book(sheets, cells))).toEqual([
      { name: "One", rows: [[], [], ["", "", "TRUE"]], more: false },
    ]);
  });

  test("a row number far down does not make a million rows", () => {
    const pages = read("d.xlsx", book(ONE, '<row r="1048576"><c><v>1</v></c></row>'));
    expect(pages![0]!.rows.length).toBeLessThanOrEqual(400);
    expect(pages![0]!.more).toBe(true);
  });

  test("a small file that unpacks to something huge is not unpacked", () => {
    const huge = book(ONE, `<row r="1"><c><v>${"1".repeat(30_000_000)}</v></c></row>`);
    expect(huge.length).toBeLessThan(200_000);
    expect(read("e.xlsx", huge)).toEqual([]);
    expect(openZip(zip({ a: "x".repeat(1_000) }), 999)!.read("a")).toBeNull();
    expect(openZip(zip({ a: "x".repeat(1_000) }), 1_000)!.read("a")).toHaveLength(1_000);
  });

  test("a damaged one is refused, not guessed at", () => {
    const good = workbook({ One: [[1]] });
    expect(read("f.xlsx", "not a workbook")).toBeNull();
    expect(read("g.xlsx", good.subarray(0, good.length - 30))).toBeNull();
    expect(read("h.xlsx", zip({ "word/document.xml": "<w/>" }))).toBeNull();
    const lying = Buffer.from(good);
    lying.writeUInt32LE(0xfffffff0, lying.length - 6);
    expect(read("i.xlsx", lying)).toBeNull();
  });
});

test("comma separated text keeps its quotes, commas and line breaks", () => {
  const rows = read(
    "a.csv",
    '\uFEFFItem,Note\r\nNail,"4 in., ""common"""\r\nTape,"two\nlines"\r\n',
  )![0]!.rows;
  expect(rows).toEqual([
    ["Item", "Note"],
    ["Nail", '4 in., "common"'],
    ["Tape", "two\nlines"],
  ]);
  expect(read("b.tsv", "a\tb,c")![0]!.rows).toEqual([["a", "b,c"]]);
});

describe("a file made to hurt", () => {
  const save = (name: string, content: Buffer) => {
    writeFileSync(join(dir, name), content);
    return join(dir, name);
  };

  test("is given up on in time, and nothing else waits for it", async () => {
    const path = save(
      "slow.xlsx",
      book(ONE, "", { "xl/sharedStrings.xml": `<sst>${"<si>".repeat(400_000)}</sst>` }),
    );
    const started = spyOn(Bun, "spawn");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    expect(await lookInSheet("a", path, 600)).toBeNull();
    clearInterval(timer);
    // One or two if it had been read on this thread.
    expect(ticks).toBeGreaterThan(5);
    expect(started).toHaveBeenCalledTimes(1);
    // Not read again to find that out again.
    expect(await lookInSheet("a", path, 600)).toBeNull();
    expect(started).toHaveBeenCalledTimes(1);
    started.mockRestore();
  });

  test("cannot make a small file into a large answer", () => {
    const cell = (r: number, c: string) => `<c r="${c}${r}" t="s"><v>0</v></c>`;
    const rows = Array.from({ length: 400 }, (_, i) => {
      const cells = "ABCDEFGHIJ".split("").map((c) => cell(i + 1, c));
      return `<row r="${i + 1}">${cells.join("")}</row>`;
    });
    const pages = read(
      "wide.xlsx",
      book(ONE, rows.join(""), {
        "xl/sharedStrings.xml": `<sst><si><t>${"x".repeat(100_000)}</t></si></sst>`,
      }),
    )!;
    expect(JSON.stringify(pages).length).toBeLessThan(2_200_000);
    expect(pages[0]!.more).toBe(true);
    expect(pages[0]!.rows[0]![0]).toHaveLength(2_001);
  });

  test("an ordinary one reads the same from its own process", async () => {
    const path = save("fine.xlsx", workbook({ Costs: [["Nails", 4.5]] }));
    expect(await lookInSheet("a", path)).toEqual(readSheet(path));
  });
});
