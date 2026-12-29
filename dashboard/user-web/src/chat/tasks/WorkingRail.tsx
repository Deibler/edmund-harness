import { PanelRightIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { IconButton } from "../shell/IconButton";
import { setPreference } from "../state/preferences";
import { WorkingNow } from "./WorkingNow";
import { useBeside } from "./beside";

const NAME = "Working now";

/** What is being worked on, in the empty margin at the right of the page. Pressing one opens it. */
export function WorkingRail() {
  const { at, middle } = useBeside();
  const open = at === "beside";
  return (
    <aside
      className="working-rail"
      data-away={open ? undefined : ""}
      inert={!open}
      aria-label={NAME}
      style={{ "--middle": `${middle}rem` } as CSSProperties}
    >
      <header>
        <h2>{NAME}</h2>
        <IconButton label="Put away" size="icon-sm" onClick={() => setPreference({ side: false })}>
          <PanelRightIcon />
        </IconButton>
      </header>
      <div>
        <WorkingNow />
      </div>
    </aside>
  );
}
