import { Empty, PageTitle } from "@/components/PageTitle";
import type { LibraryItem } from "@api/chat/types";
import { Chips } from "../parts/Chips";
import { Loaded } from "../parts/Loaded";
import { Pager } from "../parts/Pager";
import { useKept } from "../state/kept";
import { FileTile } from "./FileTile";
import { SHEETS, extensionOf } from "./kind";

type Kind = "all" | "documents" | "tables" | "pictures" | "recordings" | "pages";
const LABELS: Record<Kind, string> = {
  all: "Everything",
  documents: "Documents",
  tables: "Spreadsheets",
  pictures: "Pictures",
  recordings: "Video and sound",
  pages: "Web pages",
};

const kindOf = (i: LibraryItem): Kind => {
  if (i.kind === "image") return "pictures";
  if (i.kind === "video" || i.kind === "audio") return "recordings";
  const extension = extensionOf(i.name);
  if (i.kind === "page" || extension === "HTML") return "pages";
  return SHEETS.has(extension) || extension === "XLS" ? "tables" : "documents";
};

export default function FilesPage() {
  return (
    <>
      <PageTitle title="Files" lede="What Edmund made for you, and what you sent him." />
      <Loaded<{ items: LibraryItem[] }> from="/library">
        {({ items }) =>
          items.length === 0 ? (
            <Empty>Nothing yet. Ask Edmund for a spreadsheet, a letter or a picture.</Empty>
          ) : (
            <Gallery items={items} />
          )
        }
      </Loaded>
    </>
  );
}

function Gallery({ items }: { items: LibraryItem[] }) {
  const [kind, setKind] = useKept<Kind>("files/kind", "all");
  const kinds = (Object.keys(LABELS) as Kind[]).filter(
    (k) => k === "all" || items.some((i) => kindOf(i) === k),
  );
  const shown = kind === "all" ? items : items.filter((i) => kindOf(i) === kind);
  return (
    <>
      <Chips
        value={kind}
        onChange={setKind}
        options={kinds.map((value) => ({
          value,
          label: LABELS[value],
          count: value === "all" ? items.length : items.filter((i) => kindOf(i) === value).length,
        }))}
      />
      <Pager
        key={kind}
        name={`files/${kind}`}
        items={shown}
        idOf={(i) => i.id}
        width={10}
        height={11.5}
      >
        {(i) => <FileTile item={i} />}
      </Pager>
    </>
  );
}
