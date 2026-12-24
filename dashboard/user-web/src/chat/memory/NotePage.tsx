import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import type { Note, NoteShelf } from "@api/chat/types";
import { NotebookTextIcon } from "lucide-react";
import { DetailPage } from "../parts/DetailPage";
import { Loaded } from "../parts/Loaded";
import { write } from "../state/draft";
import { statusOf, writtenOn } from "./words";

/** One note: what it says, his exact words, and a way to put it right. */
export default function NotePage({ id }: { id: string }) {
  return (
    <Loaded<{ shelves: NoteShelf[] }> from="/notes">
      {({ shelves }) => {
        const shelf = shelves.find((s) => s.notes.some((n) => n.id === id));
        const note = shelf?.notes.find((n) => n.id === id);
        // A note he writes again is a new one.
        if (!shelf || !note) return <Empty>Edmund has changed this note since.</Empty>;
        return <OneNote note={note} shelf={shelf.title} />;
      }}
    </Loaded>
  );
}

function OneNote({ note: n, shelf }: { note: Note; shelf: string }) {
  const name = n.title || "A note";
  const ask = (text: string) => () => write({ text });
  return (
    <DetailPage
      icon={<NotebookTextIcon />}
      title={name}
      line={[shelf, statusOf(n), writtenOn(n)].filter(Boolean).join(" · ")}
      actions={
        <>
          <Button
            size="lg"
            className="rounded-full px-5"
            onClick={ask(`Your note "${name}" should say: `)}
          >
            Correct it
          </Button>
          <Button
            size="lg"
            variant="outline"
            className="rounded-full px-5"
            onClick={ask(`Please forget your note "${name}".`)}
          >
            Forget it
          </Button>
        </>
      }
    >
      <p className="standing">{n.line || n.exact}</p>
      {n.line && n.line !== n.exact ? (
        <figure className="exact">
          <figcaption>Exactly as he wrote it</figcaption>
          <blockquote>{n.exact}</blockquote>
        </figure>
      ) : null}
    </DetailPage>
  );
}
