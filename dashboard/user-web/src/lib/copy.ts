/** Putting things on the clipboard so that they arrive as they should. */

export const copyText = (text: string): Promise<void> => navigator.clipboard.writeText(text);

/**
 * What is on the page, with its shape: bold stays bold in a mail, and a table
 * becomes cells in a spreadsheet. Whatever only takes text gets the text.
 */
export async function copyShown(el: HTMLElement): Promise<void> {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const control of copy.querySelectorAll("button, [data-control]")) control.remove();
  markFormulas(copy);
  for (const part of [copy, ...copy.querySelectorAll("*")]) {
    part.removeAttribute("class");
    part.removeAttribute("style");
  }
  for (const table of copy.querySelectorAll("table")) {
    table.setAttribute("border", "1");
    table.setAttribute("style", "border-collapse:collapse");
    for (const cell of table.querySelectorAll("th, td"))
      cell.setAttribute("style", "padding:4px 8px");
  }
  const text = plainOf(el);
  if (typeof ClipboardItem === "undefined") return copyText(text);
  const as = (type: string, body: string) => ({ [type]: new Blob([body], { type }) });
  await navigator.clipboard.write([
    new ClipboardItem({ ...as("text/html", copy.outerHTML), ...as("text/plain", text) }),
  ]);
}

/** Text as it is laid out, without the words on the buttons. Tables go cell by cell, tabs between. */
function plainOf(el: HTMLElement): string {
  const controls = [...el.querySelectorAll<HTMLElement>("button, [data-control]")];
  const before = controls.map((c) => c.hidden);
  for (const c of controls) c.hidden = true;
  const marks = markFormulas(el);
  const text = el.innerText.trim();
  for (const mark of marks) mark.remove();
  controls.forEach((c, i) => {
    c.hidden = before[i] ?? false;
  });
  return text;
}

export const cellsOf = (table: HTMLTableElement): string[][] =>
  [...table.rows].map((row) => [...row.cells].map((cell) => cell.innerText.trim()));

/** A whole number of any kind: -4.20, -$1,234.50, +15%. */
const NUMBER = /^[-+][$€£¥]?[\d.,]*\d%?$/;

/**
 * Whether a spreadsheet would work a cell out instead of showing it. A table
 * can hold anything, and `-1+cmd|'/C calc'!A0` starts as a number does.
 */
const isFormula = (text: string): boolean => {
  const start = text.trimStart();
  return /^([=@\uff1d\uff20]|[-+\uff0b\uff0d](?=.))/s.test(start) && !NUMBER.test(start.trimEnd());
};

/** Put the mark that keeps a cell as text in front of the ones that need it, and return the marks. */
function markFormulas(el: HTMLElement): Text[] {
  const cells = [...el.querySelectorAll<HTMLElement>("th, td")];
  return cells
    .filter((cell) => isFormula(cell.textContent ?? ""))
    .map((cell) => {
      const mark = document.createTextNode("'");
      cell.prepend(mark);
      return mark;
    });
}

/** A file Excel opens as a table. Text that would run as a formula there stays text. */
export function csvOf(rows: string[][]): string {
  // Every cell in quotes: where Excel splits on a semicolon, an open one becomes two cells.
  const cell = (text: string) => `"${(isFormula(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
  // The mark at the front is how Excel knows the letters are UTF-8.
  return `\uFEFF${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}

/** Save something made here as a file. */
export function saveAs(name: string, type: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  saveUrl(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function saveUrl(url: string, name: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}
