import { loadPersona } from "../../../src/model/persona.ts";
import { type SessionKey, chatIdFromKey } from "../../../src/sessions/key.ts";
import {
  type NotebookNote,
  type NotebookPart,
  readNotebook,
} from "../../../src/webchat/plain/notebook.ts";
import type { PlainStore } from "../../../src/webchat/plain/store.ts";
import type { PlainWords } from "../../../src/webchat/plain/words.ts";
import type { Note, NoteShelf } from "./types.ts";

/**
 * What Edmund keeps about a person, sorted by what it is to them. His own
 * headings are for him: "Operating Principles" is how he works with you.
 */

const SHELVES: Array<{ id: string; title: string; of: RegExp }> = [
  {
    id: "you",
    title: "About you",
    of: /^(|who (they|he|she) (are|is)|right now|people|preferences)$/i,
  },
  { id: "open", title: "Still open", of: /^open items$/i },
  { id: "settled", title: "Decided and done", of: /^settled$/i },
  { id: "noticed", title: "What he noticed", of: /^what i've learned$/i },
  {
    id: "together",
    title: "How he works with you",
    of: /^(our dynamic|operating principles|standing rules|communication style|how to talk to .*)$/i,
  },
  { id: "history", title: "What you did together", of: /^(shared history|previous discussions)$/i },
];
const OTHER = { id: "other", title: "Other notes" };

/** Until it is in plain words, a note goes by the name he gave it, or by none. */
function ownWords({ about, text }: NotebookNote): PlainWords {
  if (about) return { title: about.charAt(0).toUpperCase() + about.slice(1), line: text };
  const [, lead, rest] = /^([A-Za-z][^:.]{2,48}):\s+(.+)$/.exec(text) ?? [];
  return lead && rest ? { title: lead, line: rest } : { title: "", line: text };
}

export function shelvesOf(
  parts: readonly NotebookPart[],
  words: ReadonlyMap<string, PlainWords>,
): NoteShelf[] {
  const shelves = new Map<string, NoteShelf>(
    [...SHELVES, OTHER].map(({ id, title }) => [id, { id, title, notes: [] }]),
  );
  for (const { heading, notes } of parts) {
    const id = (SHELVES.find((s) => s.of.test(heading)) ?? OTHER).id;
    shelves.get(id)!.notes.push(
      ...notes.map(
        (n): Note => ({
          id: n.key,
          ...(words.get(n.key) ?? ownWords(n)),
          exact: n.text,
          status: n.status,
          date: n.date,
        }),
      ),
    );
  }
  // The newest first; the ones he gave no date are what holds in general, and lead.
  const age = (n: Note) => n.date ?? "9999";
  for (const s of shelves.values()) s.notes.sort((a, b) => age(b).localeCompare(age(a)));
  return [...shelves.values()].filter((s) => s.notes.length > 0);
}

export function notesAbout(sessionKey: SessionKey, plain: PlainStore): NoteShelf[] {
  const body = loadPersona(null, chatIdFromKey(sessionKey)).person?.body ?? "";
  return shelvesOf(readNotebook(body), plain.of(sessionKey));
}
