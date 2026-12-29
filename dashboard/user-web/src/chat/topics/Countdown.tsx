import { comingDay } from "@/lib/time";
import type { Topic } from "@api/chat/types";
import { countdown } from "./headline";

/** How long until the day that matters. Nothing once it has passed. */
export function Countdown({ day }: { day: Topic["day"] }) {
  const until = countdown({ day });
  if (!day || !until) return null;
  return (
    <div className="countdown">
      <strong className="tnum">{until.value}</strong> {until.unit}
      <span>
        {day.label}
        {until.unit ? `, ${comingDay(day.date)}` : ""}
      </span>
    </div>
  );
}
