import { Star } from "@/components/Star";
import type { JobHelper } from "@api/chat/types";
import { CheckIcon, MinusIcon } from "lucide-react";
import { useNow } from "../state/now";
import { isTurning } from "./words";

/** Edmund, wherever he is one of those on a job. */
export const Edmund = () => (
  <span className="face" data-edmund="">
    <Star />
  </span>
);

/**
 * One helper: the first letter of its name, or the star for a copy of Edmund.
 * `live` also shows how it is doing: a ring that turns while it is heard from,
 * a dashed one until it starts, a mark once it is over.
 */
export function Face({ helper: h, live }: { helper: JobHelper; live?: boolean }) {
  const now = useNow(live === true);
  const ring = !live
    ? undefined
    : isTurning(h, now)
      ? "turning"
      : h.state === "held"
        ? "held"
        : undefined;
  return (
    <span className="face" data-ring={ring}>
      {h.copy ? <Star /> : <span aria-hidden="true">{h.name.charAt(0).toUpperCase()}</span>}
      {live ? <Mark state={h.state} /> : null}
    </span>
  );
}

function Mark({ state }: { state: JobHelper["state"] }) {
  if (state === "done") {
    return (
      <span className="face-mark text-emerald">
        <CheckIcon />
      </span>
    );
  }
  if (state !== "failed" && state !== "stopped") return null;
  return (
    <span className={`face-mark ${state === "failed" ? "text-destructive" : ""}`}>
      <MinusIcon />
    </span>
  );
}
