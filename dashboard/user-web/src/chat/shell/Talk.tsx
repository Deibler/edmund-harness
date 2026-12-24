import { rideOn } from "@/lib/riders";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { Caught } from "../Caught";
import { Composer } from "../composer/Composer";
import { DropArea } from "../composer/DropArea";
import { Home } from "../home/Home";
import { type TalkPage, isTalk } from "../state/address";
import { InTask } from "../state/in-task";
import { usePlace } from "../state/place";
import { show } from "../state/ui";
import { TaskTalk } from "../tasks/TaskTalk";
import { Conversation } from "../thread/Conversation";

/**
 * Home, the conversation and a task are one place to talk. What stands over
 * the field changes; the field stays where it is, and holds what was being
 * written there. All are kept while another page is in front, so coming back
 * is to the same place.
 */
export function Talk({ ready }: { ready: boolean }) {
  const { page, id } = usePlace((s) => s);
  // On the way to another page it fades as it was.
  const last = useRef<{ page: TalkPage; task: string | null }>({ page: "home", task: null });
  const here = isTalk(page);
  if (here) last.current = { page, task: page === "task" ? id : last.current.task };
  const now = last.current;
  const inTask = now.page === "task" ? now.task : null;
  const field = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (field.current ? rideOn(field.current) : undefined), []);
  return (
    <div className="layer" {...awayUnless(here)}>
      <InTask value={inTask}>
        <DropArea>
          <div className="relative min-h-0 flex-1">
            <InTask value={null}>
              <View on={now.page === "conversation"}>
                <Conversation />
              </View>
              <View on={now.page === "home"}>
                <Home />
              </View>
            </InTask>
            <View on={inTask !== null}>
              <InTask value={now.task}>
                {now.task ? <TaskTalk key={now.task} id={now.task} /> : null}
              </InTask>
            </View>
          </div>
          <div ref={field} className="talk-field">
            <Composer
              shown={here && ready}
              placeholder={inTask ? "Message Edmund in this task" : undefined}
              onSent={() => !inTask && show("conversation")}
            />
          </div>
        </DropArea>
      </InTask>
    </div>
  );
}

const awayUnless = (here: boolean) => ({ "data-away": here ? undefined : "", inert: !here });

function View({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <div className="layer" {...awayUnless(on)}>
      <Caught>{children}</Caught>
    </div>
  );
}
