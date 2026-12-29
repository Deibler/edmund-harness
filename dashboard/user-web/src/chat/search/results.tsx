import { plainWords } from "@/lib/format";
import { dayAndTime, shortWhen } from "@/lib/time";
import type { LibraryItem, NoteShelf, Scheduled, SearchHit } from "@api/chat/types";
import { BellIcon, NotebookTextIcon, SquarePenIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { asFile, describe, view } from "../files/file";
import { writtenOn } from "../memory/words";
import { dayOf, upcoming } from "../reminders/upcoming";
import type { Page } from "../state/address";
import { get } from "../state/api";
import { useResource } from "../state/resource";
import { useSession } from "../state/session";
import { show, ui } from "../state/ui";
import { TaskMark } from "../tasks/TaskMark";
import { asOne, eachWork, nameOfWork } from "../tasks/group";
import { placeOfWork } from "../tasks/words";
import { AreaIcon } from "../topics/AreaIcon";
import type { Scope } from "./scopes";

export type Result = {
  key: string;
  icon: ReactNode;
  title: string;
  line?: string;
  when?: string;
  open: () => void;
};
export type Found = { scope: Exclude<Scope, "all">; title: string; results: Result[] };

const PAUSE_MS = 180;
/** Of each kind, when several are shown together. */
const FEW = 4;
const MANY = 40;

/** What matches, kind by kind. With nothing typed yet, the latest of the kind looked through. */
export function useResults(query: string, scope: Scope): Found[] {
  const { items: topics } = useSession((s) => s.topics);
  const tasks = useSession((s) => s.tasks);
  const work = useSession((s) => s.work);
  const files = useResource<{ items: LibraryItem[] }>("/library").data?.items ?? [];
  const jobs = useResource<{ items: Scheduled[] }>("/schedules").data?.items ?? [];
  const shelves = useResource<{ shelves: NoteShelf[] }>("/notes").data?.shelves ?? [];
  const hits = useHits(scope === "all" || scope === "messages" ? query : "");

  const needle = query.toLowerCase();
  const has = (...texts: string[]) => texts.some((t) => t.toLowerCase().includes(needle));
  const to = (page: Page, id?: string) => () => show(page, id);

  const all: Found[] = [
    {
      scope: "topics",
      title: "Topics",
      results: topics
        .filter((t) => has(t.title, t.summary, ...t.facts.map((f) => `${f.label} ${f.value}`)))
        .map((t) => ({
          key: t.id,
          icon: <AreaIcon area={t.area} />,
          title: t.title,
          line: t.summary,
          when: shortWhen(t.lastMs),
          open: to("topic", t.id),
        })),
    },
    {
      scope: "files",
      title: "Files",
      results: files
        .filter((f) => has(f.name, describe(f.name, f.kind).word))
        .map((f) => {
          const { word, icon: Icon } = describe(f.name, f.kind);
          const open = () => {
            if (f.kind !== "page") return view(asFile(f));
            ui.set({ search: false });
            window.open(f.url, "_blank", "noopener");
          };
          return {
            key: f.id,
            icon: <Icon />,
            title: f.name,
            line: word,
            when: shortWhen(f.atMs),
            open,
          };
        }),
    },
    {
      scope: "tasks",
      title: "Tasks",
      results: [
        ...tasks
          .filter((t) => has(t.title, t.last.text))
          .map((t) => ({
            key: t.id,
            icon: <SquarePenIcon />,
            title: t.title,
            line: plainWords(t.last.text),
            when: shortWhen(t.last.atMs),
            open: to("task", t.id),
          })),
        ...eachWork(work)
          .filter((w) => has(nameOfWork(w), ...w.items.map((i) => i.title)))
          .map((w) => ({
            key: w.id,
            icon: <TaskMark status={asOne(w).status} />,
            title: nameOfWork(w),
            line: w.items.length === 1 ? "Done by an agent" : `Done by ${w.items.length} agents`,
            when: shortWhen(w.items[0]!.startedMs),
            open: to(...placeOfWork(w)),
          })),
      ],
    },
    {
      scope: "reminders",
      title: "Reminders",
      results: upcoming(jobs)
        .filter((r) => has(r.title, r.line))
        .map((r) => ({
          key: r.id,
          icon: <BellIcon />,
          title: r.title,
          line: r.line,
          when: dayOf(r),
          open: to("reminders"),
        })),
    },
    {
      scope: "memory",
      title: "What he remembers",
      results: shelves
        .flatMap((shelf) => shelf.notes)
        .filter((n) => has(n.title, n.line, n.exact))
        .map((n) => ({
          key: n.id,
          icon: <NotebookTextIcon />,
          title: n.title,
          line: n.line,
          when: writtenOn(n),
          open: to("note", n.id),
        })),
    },
    {
      scope: "messages",
      title: "Messages",
      results: hits.map((h) => ({
        key: h.id,
        icon: null,
        title: around(h.text, needle),
        line: `${h.from === "you" ? "You" : "Edmund"}${h.task ? ", in a task" : ""}`,
        when: dayAndTime(h.atMs),
        open: h.task ? to("task", h.task) : to("moment", String(h.atMs)),
      })),
    },
  ];
  if (scope === "all" && !needle) return [];
  return all
    .filter((f) => (scope === "all" || f.scope === scope) && f.results.length > 0)
    .map((f) => ({ ...f, results: f.results.slice(0, scope === "all" ? FEW : MANY) }));
}

/** The part of a long message where the match is. */
const around = (text: string, needle: string): string => {
  const at = text.toLowerCase().indexOf(needle);
  return at > 80 ? `…${text.slice(at - 40, at + 200)}` : text.slice(0, 240);
};

/** Messages are searched on the server, a moment after the typing stops. */
function useHits(query: string): SearchHit[] {
  const [hits, setHits] = useState<SearchHit[]>([]);
  useEffect(() => {
    if (!query) return setHits([]);
    let current = true;
    const timer = setTimeout(async () => {
      const path = `/search?q=${encodeURIComponent(query)}`;
      const found = await get<{ items: SearchHit[] }>(path).catch(() => ({ items: [] }));
      if (current) setHits(found.items);
    }, PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query]);
  return hits;
}
