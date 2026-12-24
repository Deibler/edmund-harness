import { cellsOf, copyShown, csvOf, saveAs } from "@/lib/copy";
import { DownloadIcon } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { CopyButton } from "./CopyButton";
import { Button } from "./ui/button";

/** A table that can be taken elsewhere: it pastes as cells, and saves as a file Excel opens. */
export function DataTable({ name, children }: { name: string; children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null);
  const save = () => {
    if (table.current)
      saveAs(`${name}.csv`, "text/csv;charset=utf-8", csvOf(cellsOf(table.current)));
  };
  return (
    <figure className="table-block">
      <div className="table-scroll">
        <table ref={table}>{children}</table>
      </div>
      <div data-control="" className="table-actions">
        <CopyButton
          words
          label="Copy table"
          copy={async () => {
            if (table.current) await copyShown(table.current);
          }}
        />
        <Button variant="ghost" size="sm" onClick={save}>
          <DownloadIcon className="size-3.5" /> Download for Excel
        </Button>
      </div>
    </figure>
  );
}
