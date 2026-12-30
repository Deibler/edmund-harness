import { type ReactNode, Suspense, lazy, useEffect, useLayoutEffect, useRef } from "react";
import { Caught } from "../Caught";
import { DropArea } from "../composer/DropArea";
import { type Page as Name, type TalkPage, isJob, isReadOnly } from "../state/address";
import { usePlace } from "../state/place";
import { useLeaving } from "./useLeaving";

type InFront = Exclude<Name, TalkPage>;

const LOAD = {
  topics: () => import("../topics/TopicsPage"),
  topic: () => import("../topics/TopicPage"),
  said: () => import("../topics/SaidPage"),
  tasks: () => import("../tasks/TasksPage"),
  work: () => import("../tasks/WorkPage"),
  job: () => import("../jobs/JobPage"),
  files: () => import("../files/FilesPage"),
  file: () => import("../files/FilePage"),
  reminders: () => import("../reminders/RemindersPage"),
  memory: () => import("../memory/MemoryPage"),
  note: () => import("../memory/NotePage"),
  moment: () => import("../thread/MomentPage"),
  settings: () => import("../settings/SettingsPage"),
};
const TopicsPage = lazy(LOAD.topics);
const TopicPage = lazy(LOAD.topic);
const SaidPage = lazy(LOAD.said);
const TasksPage = lazy(LOAD.tasks);
const WorkPage = lazy(LOAD.work);
const JobPage = lazy(LOAD.job);
const FilesPage = lazy(LOAD.files);
const FilePage = lazy(LOAD.file);
const RemindersPage = lazy(LOAD.reminders);
const MemoryPage = lazy(LOAD.memory);
const NotePage = lazy(LOAD.note);
const MomentPage = lazy(LOAD.moment);
const SettingsPage = lazy(LOAD.settings);

const PAGES: Record<InFront, (id: string) => ReactNode> = {
  topics: () => <TopicsPage />,
  topic: (id) => <TopicPage id={id} />,
  said: (id) => <SaidPage id={id} />,
  tasks: () => <TasksPage />,
  work: (id) => <WorkPage id={id} />,
  job: (id) => <JobPage job={id} />,
  agent: (id) => <JobPage helper={id} />,
  files: () => <FilesPage />,
  file: (id) => <FilePage id={id} />,
  reminders: () => <RemindersPage />,
  memory: () => <MemoryPage />,
  note: (id) => <NotePage id={id} />,
  moment: (id) => <MomentPage atMs={Number(id)} />,
  settings: () => <SettingsPage />,
};
const isInFront = (page: Name): page is InFront => page in PAGES;

/** Lines of words with no card under them: the cloth keeps quiet behind the whole page. */
const READING = new Set<Name>(["tasks", "reminders", "files"]);
/** As tall as the window and no taller: what does not fit is a leaf further (parts/Pager.tsx). */
const ONE_SCREEN = new Set<Name>([
  "topics",
  "tasks",
  "work",
  "files",
  "file",
  "reminders",
  "memory",
]);

/** How far down each step of the way was scrolled, so going back is going back to it. */
const scrolled = new Map<number, number>();

/** The page in front of the place to talk, and for a moment the one it came after. */
export function Pages() {
  const { page, id, at } = usePlace((s) => s);
  // From one helper to the next on a job is a look at the same page.
  const shown = useLeaving({ page, id, at }, `${at}/${isJob(page) ? "job" : `${page}/${id}`}`);
  // The rest are fetched once the first screen is up, so no page opens empty.
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const load of Object.values(LOAD)) void load().catch(() => {});
    }, 1_500);
    return () => clearTimeout(timer);
  }, []);
  return shown.map(({ item, key }, i) =>
    isInFront(item.page) ? (
      <Page key={key} {...item} page={item.page} leaving={i < shown.length - 1} />
    ) : null,
  );
}

function Page({
  page,
  id,
  at,
  leaving,
}: { page: InFront; id: string | null; at: number; leaving: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = scrolled.get(at) ?? 0;
  }, [at]);
  return (
    <div className="layer" data-away={leaving ? "" : undefined} inert={leaving}>
      <DropArea>
        <div
          ref={box}
          onScroll={(e) => !leaving && scrolled.set(at, e.currentTarget.scrollTop)}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          <Suspense fallback={null}>
            <div
              data-page={page}
              data-fit={ONE_SCREEN.has(page) ? "" : undefined}
              data-words={READING.has(page) ? "" : undefined}
              data-read-only={isReadOnly(page) || undefined}
              className="page arrive"
            >
              <Caught>{PAGES[page](id ?? "")}</Caught>
            </div>
          </Suspense>
        </div>
      </DropArea>
    </div>
  );
}
