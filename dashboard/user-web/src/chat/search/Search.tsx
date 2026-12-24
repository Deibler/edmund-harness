import { SearchIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { Panel } from "../parts/Panel";
import { partOf } from "../state/address";
import { place } from "../state/place";
import { ui } from "../state/ui";
import { type Result, useResults } from "./results";
import { type Scope, scopeOf, searchWords, wordsFor } from "./scopes";

/** One search for the whole site, over the page it was opened from and starting with what is on it. */
export default function Search() {
  const [scope, setScope] = useState<Scope>(() => scopeOf(partOf(place.get().page)));
  const [text, setText] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const query = text.trim();
  const found = useResults(query, scope);
  const everywhere = () => {
    setScope("all");
    field.current?.focus();
  };

  /** Up and down go through the results, and Enter in the field opens the first. */
  const onKeyDown = (e: KeyboardEvent) => {
    const rows = [...(list.current?.querySelectorAll("button") ?? [])];
    const now = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Enter" && now < 0) rows[0]?.click();
    if (e.key === "Backspace" && !text && now < 0) setScope("all");
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const next = now + (e.key === "ArrowDown" ? 1 : -1);
    (rows[next] ?? field.current)?.focus();
  };

  return (
    <Panel
      title={searchWords(scope)}
      className="top-[max(1rem,12dvh)] max-h-[min(38rem,76dvh)] translate-y-0 rounded-(--float-radius) sm:max-w-2xl"
      onKeyDown={onKeyDown}
      onClose={() => ui.set({ search: false })}
      bar={
        <div className="search-field">
          <SearchIcon />
          {scope === "all" ? null : (
            <button type="button" aria-label="Search everything instead" onClick={everywhere}>
              {wordsFor(scope)} <XIcon />
            </button>
          )}
          <input
            ref={field}
            type="search"
            enterKeyHint="search"
            // biome-ignore lint/a11y/noAutofocus: it was opened to be typed in
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={scope === "all" ? "Search everything" : "Search"}
            aria-label={searchWords(scope)}
          />
        </div>
      }
    >
      <div ref={list} className="search-results">
        {found.map((f) => (
          <section key={f.scope}>
            <h2>{f.title}</h2>
            {f.results.map((r) => (
              <ResultRow key={r.key} result={r} query={query} />
            ))}
          </section>
        ))}
        {query && found.length === 0 ? (
          <p className="px-4 py-6 text-muted-foreground">Nothing matches.</p>
        ) : null}
        {!query && scope === "all" ? (
          <p className="px-4 py-6 text-muted-foreground">
            Messages, topics, files, tasks, reminders and what Edmund remembers.
          </p>
        ) : null}
        {query && scope !== "all" ? (
          <button type="button" className="search-row" onClick={everywhere}>
            <SearchIcon />
            <span>Search everything for "{query}"</span>
          </button>
        ) : null}
      </div>
    </Panel>
  );
}

function ResultRow({ result: r, query }: { result: Result; query: string }) {
  return (
    <button type="button" className="search-row" onClick={r.open}>
      {r.icon}
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2">
          <Marked text={r.title} query={query} />
        </span>
        {r.line ? (
          <span className="block truncate text-xs text-muted-foreground">{r.line}</span>
        ) : null}
      </span>
      {r.when ? <span className="note tnum">{r.when}</span> : null}
    </button>
  );
}

function Marked({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}
