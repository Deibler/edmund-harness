import { IconButton } from "../shell/IconButton";
import { setPreference, usePreference } from "../state/preferences";
import { show } from "../state/ui";
import { useWorking } from "./useWorking";

/** How many are at work, in the bar while the rail is not on the page. */
export function WorkingButton() {
  const { running } = useWorking();
  const kept = usePreference("side");
  const open = () => (kept ? show("tasks") : setPreference({ side: true }));
  return (
    <IconButton label={`${running} being worked on`} className="arrive" onClick={open}>
      <WorkingCount running={running} />
    </IconButton>
  );
}

/** The ring that turns while something is being done, around how many. */
export const WorkingCount = ({ running }: { running: number }) => (
  <span className="working-count tnum" aria-label={`${running} being worked on`}>
    {running}
  </span>
);
