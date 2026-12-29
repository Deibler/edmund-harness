import { XIcon } from "lucide-react";
import { clearAbout, useDraft } from "../state/draft";
import { useTaskId } from "../state/in-task";

/** What the message goes on with, so Edmund knows without being told. */
export function AboutChip() {
  const task = useTaskId();
  const about = useDraft((d) => d.about);
  if (!about) return null;
  return (
    <p className="about-chip arrive">
      <span className="text-muted-foreground">About</span>
      <span className="truncate font-medium">{about.title}</span>
      <button
        type="button"
        aria-label={`Not about ${about.title}`}
        onClick={() => clearAbout(task)}
      >
        <XIcon />
      </button>
    </p>
  );
}
