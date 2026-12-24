import type { LibraryItem } from "@api/chat/types";

/** What a file is, in the words people use for it. */

export const extensionOf = (name: string) =>
  name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase() : "";

export const SHEETS = new Set(["XLSX", "XLSM", "CSV", "TSV"]);

const NAMES: Record<string, string> = {
  XLSX: "Excel",
  XLSM: "Excel",
  XLS: "Excel",
  CSV: "Table",
  TSV: "Table",
  DOCX: "Word",
  DOC: "Word",
  PPTX: "PowerPoint",
  PDF: "PDF",
  MD: "Document",
  TXT: "Text",
  HTML: "Web page",
  HTM: "Web page",
};
const KINDS: Record<LibraryItem["kind"], string | null> = {
  page: "Web page",
  image: "Picture",
  video: "Video",
  audio: "Sound",
  file: null,
};

export function wordFor(name: string, kind: LibraryItem["kind"]): string {
  const extension = extensionOf(name);
  return KINDS[kind] ?? NAMES[extension] ?? (extension || "File");
}

const FILES = "/files/";
/** What a file goes by in the address of its page: its own, without what all of them share. */
export const keyOf = (url: string) => (url.startsWith(FILES) ? url.slice(FILES.length) : url);
