import type { SheetPage } from "@api/chat/types";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useResource } from "../state/resource";
import { cellsPath } from "./file";
import { SHEETS, extensionOf } from "./kind";
import { useText } from "./useText";

const ROWS = 7;
const COLUMNS = 4;
const TEXT = new Set(["MD", "TXT"]);

export const canPeek = (name: string) =>
  SHEETS.has(extensionOf(name)) || TEXT.has(extensionOf(name));

/** The top of a document or a spreadsheet, small, as its picture in the gallery. */
export function FilePeek({ file, fallback }: { file: Peeked; fallback: ReactNode }) {
  const place = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const watch = new IntersectionObserver(([at]) => at?.isIntersecting && setNear(true), {
      rootMargin: "300px",
    });
    if (place.current) watch.observe(place.current);
    return () => watch.disconnect();
  }, []);
  const Peek = SHEETS.has(extensionOf(file.name)) ? SheetPeek : TextPeek;
  return (
    <span ref={place} className="peek" aria-hidden="true">
      {near ? <Peek file={file} fallback={fallback} /> : null}
    </span>
  );
}

type Peeked = { name: string; url: string };

function SheetPeek({ file, fallback }: { file: Peeked; fallback: ReactNode }) {
  const { data, error } = useResource<{ sheets: SheetPage[] }>(cellsPath(file.url));
  const rows = data?.sheets[0]?.rows.slice(0, ROWS) ?? [];
  if (error || (data && rows.length === 0)) return fallback;
  return (
    <span className="peek-sheet tnum">
      {rows.flatMap((row, y) =>
        Array.from({ length: COLUMNS }, (_, x) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a cell is its place
          <span key={`${y}/${x}`}>{row[x]}</span>
        )),
      )}
    </span>
  );
}

function TextPeek({ file, fallback }: { file: Peeked; fallback: ReactNode }) {
  const { text, failed } = useText(file.url);
  if (failed) return fallback;
  const [first = "", ...rest] = plain(text ?? "").split("\n");
  return (
    <span className="peek-text">
      <strong>{first}</strong>
      {rest.join("\n")}
    </span>
  );
}

/** The words of a document without the marks that shape them. */
const plain = (markdown: string) =>
  markdown
    .slice(0, 900)
    .replace(/^\|[\s:|-]+\|$/gm, "")
    .replace(/^\s*\|\s*|\s*\|\s*$/gm, "")
    .replace(/\s*\|\s*/g, "   ")
    .replace(/^#+\s*|[*_`>]/gm, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
