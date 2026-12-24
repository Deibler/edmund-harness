import { Empty, PageTitle } from "@/components/PageTitle";
import type { NoteShelf } from "@api/chat/types";
import { Chips } from "../parts/Chips";
import { Loaded } from "../parts/Loaded";
import { Pager } from "../parts/Pager";
import { useKept } from "../state/kept";
import { show } from "../state/ui";
import { NoteLine } from "./NoteLine";

/** An open notebook: a line for each thing he keeps, two pages at a time. */
export default function MemoryPage() {
  return (
    <>
      <PageTitle title="What he remembers" lede="Only you and Edmund see this." />
      <Loaded<{ shelves: NoteShelf[] }> from="/notes">
        {({ shelves }) =>
          shelves.length === 0 ? (
            <Empty>Nothing yet. He writes things down as you talk.</Empty>
          ) : (
            <Notebook shelves={shelves} />
          )
        }
      </Loaded>
    </>
  );
}

function Notebook({ shelves }: { shelves: NoteShelf[] }) {
  const [id, setId] = useKept("shelf", shelves[0]!.id);
  const shelf = shelves.find((s) => s.id === id) ?? shelves[0]!;
  return (
    <>
      <Chips
        value={shelf.id}
        onChange={setId}
        options={shelves.map((s) => ({ value: s.id, label: s.title, count: s.notes.length }))}
      />
      <Pager
        key={shelf.id}
        name={`notes/${shelf.id}`}
        className="ruled"
        items={shelf.notes}
        idOf={(n) => n.id}
        width={21}
        height={4.75}
        gap={0}
        most={2}
        down
      >
        {(note) => <NoteLine note={note} onOpen={() => show("note", note.id)} />}
      </Pager>
    </>
  );
}
