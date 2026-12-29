import { Wordmark } from "@/components/Wordmark";
import { hasRoom } from "@/lib/room";
import { cn } from "@/lib/utils";
import { ArrowLeftIcon, ArrowRightIcon, EyeOffIcon, PanelLeftIcon, SearchIcon } from "lucide-react";
import { setCovered } from "../state/cover";
import { back, forward, usePlace } from "../state/place";
import { preferences, setPreference, usePreference } from "../state/preferences";
import { isWorking, useSession } from "../state/session";
import { ui } from "../state/ui";
import { WorkingButton } from "../tasks/WorkingButton";
import { useBeside } from "../tasks/beside";
import { IconButton } from "./IconButton";

const ICON = "size-[1.125rem] max-md:size-[1.3125rem]";

/** Beside the page where there is room for it, over it where there is not. */
const toggleMenu = () => {
  if (hasRoom()) setPreference({ rail: !preferences().rail });
  else ui.set({ menu: true });
};

/** Ways around: the menu, back and forward, and the quick hide. */
export function TopBar() {
  const rail = usePreference("rail");
  const working = useSession(isWorking);
  const away = useBeside().at === "away";
  const { at, top } = usePlace((s) => s);
  /** The menu carries the name and the search where it stands beside the page, and on a phone the search. */
  const inMenu = cn(rail && "md:hidden");
  return (
    <header className="top-bar">
      <div className="bar-group">
        <IconButton label="Menu" data-tour="menu" onClick={toggleMenu}>
          <PanelLeftIcon className={ICON} />
        </IconButton>
        <IconButton label="Back" disabled={at === 0} onClick={back} className="bar-back">
          <ArrowLeftIcon className={ICON} />
        </IconButton>
        <IconButton
          label="Forward"
          disabled={at === top}
          onClick={forward}
          className="max-md:hidden"
        >
          <ArrowRightIcon className={ICON} />
        </IconButton>
      </div>
      <Wordmark working={working} className={inMenu} />
      <div className="bar-group">
        {away ? <WorkingButton /> : null}
        <IconButton
          label="Search"
          onClick={() => ui.set({ search: true })}
          className={cn("max-md:hidden", inMenu)}
        >
          <SearchIcon className={ICON} />
        </IconButton>
        <IconButton
          label="Hide"
          hint="Esc twice"
          data-tour="hide"
          data-hide
          onClick={() => setCovered(true)}
        >
          <EyeOffIcon className={ICON} />
        </IconButton>
      </div>
    </header>
  );
}
