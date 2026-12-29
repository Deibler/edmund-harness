import type { Note } from "@api/chat/types";
import { writtenOn } from "./words";

/** One note on one line of the page: what it is about, and what it says in a sentence. */
export function NoteLine({ note: n, onOpen }: { note: Note; onOpen: () => void }) {
  return (
    <button type="button" className="note-line" onClick={onOpen}>
      {n.title ? <strong>{n.title}</strong> : null}
      <time className="note">{writtenOn(n)}</time>
      <span>{n.line}</span>
    </button>
  );
}
