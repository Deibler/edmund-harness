import { Button } from "@/components/ui/button";
import { hasRoom } from "@/lib/room";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Step } from "./steps";

const ROOM = 8;
const CARD = { width: 320, height: 210, gap: 14 };

type Box = { x: number; y: number; width: number; height: number };

const seen = (name: string): Box | null => {
  for (const el of document.querySelectorAll(`[data-tour="${name}"]`)) {
    const { x, y, width, height } = el.getBoundingClientRect();
    if (width > 0 && x >= 0 && x < innerWidth && !el.closest("[inert]")) {
      return { x, y, width, height };
    }
  }
  return null;
};

/**
 * Beside what it explains where there is room, or else above or below it, and
 * always whole. On a phone it stands at the end of the screen the thing is not at.
 */
function cardAt(b: Box): CSSProperties {
  if (!hasRoom()) {
    const low = b.y + b.height / 2 > innerHeight / 2;
    return { left: 12, right: 12, [low ? "top" : "bottom"]: 12 };
  }
  const width = Math.min(CARD.width, innerWidth - 24);
  const within = (v: number, size: number, all: number) =>
    Math.max(12, Math.min(v, all - size - 12));
  const beside = b.x + b.width + CARD.gap;
  if (b.width < innerWidth / 3 && beside + width < innerWidth) {
    return { width, left: beside, top: within(b.y - ROOM, CARD.height, innerHeight) };
  }
  const left = within(b.x + b.width / 2 - width / 2, width, innerWidth);
  return b.y > innerHeight / 2
    ? { width, left, bottom: innerHeight - b.y + ROOM + CARD.gap }
    : {
        width,
        left,
        top: within(b.y + b.height + ROOM + CARD.gap, CARD.height, innerHeight),
      };
}

/** One thing on the page, lit, with a card that says what it is for. */
export function Spotlight({
  step,
  count,
  last,
  onNext,
  onBack,
  onEnd,
}: {
  step: Step;
  count: string;
  last: boolean;
  onNext: () => void;
  onBack?: () => void;
  onEnd: () => void;
}) {
  const [box, setBox] = useState<Box | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  useLayoutEffect(() => {
    const look = () => setBox(seen(step.at) ?? (step.else ? seen(step.else) : null));
    look();
    next.current?.focus();
    addEventListener("resize", look);
    return () => removeEventListener("resize", look);
  }, [step]);
  if (!box) return <dialog ref={dialog} className="spotlight" />;
  const lit = {
    left: box.x - ROOM,
    top: box.y - ROOM,
    width: box.width + 2 * ROOM,
    height: box.height + 2 * ROOM,
  };
  return (
    <dialog
      ref={dialog}
      className="spotlight"
      aria-labelledby="tour-title"
      aria-describedby="tour-text"
      onCancel={onEnd}
    >
      <div className="spotlight-hole" style={lit} />
      <div key={step.at} className="spotlight-card arrive" style={cardAt(box)}>
        <p className="tnum text-xs text-muted-foreground">{count}</p>
        <h2 id="tour-title">{step.title}</h2>
        <p id="tour-text">{step.text}</p>
        <div className="flex items-center gap-2 pt-3">
          <Button ref={next} size="lg" className="rounded-full px-5" onClick={onNext}>
            {last ? "Start talking" : "Next"}
          </Button>
          {onBack ? (
            <Button size="lg" variant="ghost" className="rounded-full" onClick={onBack}>
              Back
            </Button>
          ) : null}
          {last ? null : (
            <Button size="lg" variant="ghost" className="ml-auto rounded-full" onClick={onEnd}>
              Skip
            </Button>
          )}
        </div>
      </div>
    </dialog>
  );
}
