import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { SheetPage } from "@api/chat/types";
import { useState } from "react";
import { Loaded } from "../parts/Loaded";
import { cellsPath } from "./file";

/** A look inside a spreadsheet, with its sheets along the bottom as Excel has them. */
export function SheetView({ url }: { url: string }) {
  return (
    <Loaded<{ sheets: SheetPage[] }> from={cellsPath(url)}>
      {({ sheets }) => <Sheets sheets={sheets} />}
    </Loaded>
  );
}

function Sheets({ sheets }: { sheets: SheetPage[] }) {
  const [open, setOpen] = useState(0);
  const sheet = sheets[open];
  if (!sheet) return <p className="p-6 text-muted-foreground">There is nothing in this one.</p>;
  const width = Math.max(1, ...sheet.rows.map((r) => r.length));
  return (
    <div className="flex size-full flex-col self-stretch">
      <div className="min-h-0 flex-1 overflow-auto bg-card">
        <table className="sheet tnum">
          <thead>
            <tr>
              <th />
              {Array.from({ length: width }, (_, i) => (
                <th key={letters(i)}>{letters(i)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, y) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows and columns are their place
              <tr key={y}>
                <th>{y + 1}</th>
                {Array.from({ length: width }, (_, x) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: see above
                  <td key={x} data-number={isNumber(row[x]) || undefined}>
                    {row[x]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {sheet.more ? (
          <p className="p-4 text-sm text-muted-foreground">
            This is the beginning. Download the file to see all of it.
          </p>
        ) : null}
      </div>
      {sheets.length > 1 ? (
        <Tabs value={open} onValueChange={setOpen} className="shrink-0 border-t p-2">
          <TabsList className="max-w-full justify-start overflow-x-auto">
            {sheets.map((s, i) => (
              <TabsTrigger key={s.name} value={i}>
                {s.name}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
    </div>
  );
}

const isNumber = (text = "") => /^-?[$€£¥]?[\d,]+(\.\d+)?%?$/.test(text);

/** 0 is A, 26 is AA. */
const letters = (i: number): string =>
  (i >= 26 ? letters(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));
