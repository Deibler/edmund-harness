import { Silk } from "@/components/Silk";
import { Wordmark } from "@/components/Wordmark";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ArrowLeftIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Caught } from "../chat/Caught";
import JobPage from "../chat/jobs/JobPage";
import { IconButton } from "../chat/shell/IconButton";
import { isReadOnly } from "../chat/state/address";
import { groupKey, usePlace } from "../chat/state/place";
import { useSession } from "../chat/state/session";
import { show } from "../chat/state/ui";
import { isRunning } from "../chat/tasks/words";
import { GroupTasks } from "./GroupTasks";

/**
 * What Edmund is doing for a group, for anyone in it who has the link: the
 * tasks, and the page of each job as its own person would see it. Nothing on
 * it does anything. There is no conversation here, and no way to one.
 */
export function App() {
  const phase = useSession((s) => s.phase);
  return (
    <TooltipProvider delay={400}>
      <Caught>
        {phase === "ready" ? (
          <Ready />
        ) : phase === "signed-out" ? (
          <Ended />
        ) : (
          <Alone>
            {phase === "loading" ? (
              <span className="spinner arrive [animation-delay:0s,400ms]" />
            ) : (
              <p>This page cannot be reached right now. It keeps trying.</p>
            )}
          </Alone>
        )}
      </Caught>
    </TooltipProvider>
  );
}

function Ready() {
  const { page, id } = usePlace((s) => s);
  const working = useSession((s) => s.work.some(isRunning));
  const connected = useSession((s) => s.connected);
  const looking = isReadOnly(page) && id !== null;
  return (
    <>
      <Silk moving={working && !looking} />
      <div className="shell" data-rail="closed">
        <main data-read-only={looking || undefined}>
          <header className="top-bar">
            <div className="bar-group">
              {looking ? (
                <IconButton label="All tasks" onClick={() => show("home")}>
                  <ArrowLeftIcon className="size-[1.125rem] max-md:size-[1.3125rem]" />
                </IconButton>
              ) : null}
            </div>
            <Wordmark working={working} />
            <output className="bar-group">
              {connected ? null : (
                <span className="pr-2 text-xs text-muted-foreground">Reconnecting</span>
              )}
            </output>
          </header>
          <div className="relative min-h-0 flex-1 overflow-y-auto">
            <div
              key={looking ? "job" : "tasks"}
              className="page arrive"
              data-read-only={looking || undefined}
            >
              {looking ? (
                page === "job" ? (
                  <JobPage job={id} />
                ) : (
                  <JobPage helper={id} />
                )
              ) : (
                <GroupTasks />
              )}
            </div>
          </div>
        </main>
      </div>
    </>
  );
}

/** No key in the address, or one that opens nothing any more. */
function Ended() {
  return (
    <Alone>
      <h1 className="font-heading text-2xl">
        {groupKey ? "This link has ended" : "This page needs its link"}
      </h1>
      <p>
        {groupKey
          ? "Ask Edmund for a new one in the group."
          : "Open it from the text Edmund sent the group."}
      </p>
    </Alone>
  );
}

function Alone({ children }: { children: ReactNode }) {
  return (
    <>
      <Silk />
      <main className="fixed inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-foreground">
        {children}
      </main>
    </>
  );
}
