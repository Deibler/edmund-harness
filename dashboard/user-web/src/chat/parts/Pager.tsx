import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useKept } from "../state/kept";

type Fit = { cols: number; rows: number };

const rem = (n: number) =>
  n * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
/** Around each leaf, so that a shadow is not cut off at its edge. */
const EDGE = 0.5;

/** A row takes up what room is left over, up to this much of its own height. */
const STRETCH = 1.15;

const fitting = (room: number, each: number, gap: number) =>
  Math.max(1, Math.floor((room + gap) / (each + gap)));

/**
 * A list laid out a screen at a time: as many as the window has room for, and
 * the rest a swipe or a press away. No list on the site runs on down the page.
 */
export function Pager<T>({
  name,
  items,
  idOf,
  width,
  height,
  gap = 0.75,
  most = Number.POSITIVE_INFINITY,
  down,
  className,
  children,
}: {
  /** Which list it is, so that coming back finds the leaf that was open. */
  name: string;
  items: T[];
  idOf: (item: T) => string;
  /** The least one of them needs, in rem. */
  width: number;
  height: number;
  gap?: number;
  /** Columns, at most. */
  most?: number;
  /** Read down one column and then the next, like a page. */
  down?: boolean;
  className?: string;
  children: (item: T) => ReactNode;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<Fit | null>(null);
  const [first, setFirst] = useKept(`${name}/first`, 0);

  useLayoutEffect(() => {
    const box = track.current;
    if (!box) return;
    const measure = () => {
      const cols = Math.min(most, fitting(box.clientWidth - 2 * rem(EDGE), rem(width), rem(gap)));
      const rows = fitting(box.clientHeight - 2 * rem(EDGE), rem(height), rem(gap));
      setFit((was) => (was?.cols === cols && was.rows === rows ? was : { cols, rows }));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(box);
    return () => watch.disconnect();
  }, [width, height, gap, most]);

  // Read down, a second column is begun only when the first is full.
  const filled = Math.max(1, Math.ceil(items.length / (fit?.rows ?? 1)));
  const cols = down ? Math.min(fit?.cols ?? 1, filled) : (fit?.cols ?? 1);
  const each = cols * (fit?.rows ?? 1);
  const leaves = Math.max(1, Math.ceil(items.length / each));
  // The only leaf is as tall as what is on it.
  const rows = leaves === 1 ? Math.ceil(items.length / cols) : (fit?.rows ?? 1);
  const short = rows < (fit?.rows ?? 1);
  const leaf = Math.min(leaves - 1, Math.floor(first / each));

  // Another size, another list, or back again: the leaf with the same first one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when what is laid out changes
  useLayoutEffect(() => {
    const box = track.current;
    if (box && fit) box.scrollTo({ left: leaf * box.clientWidth, behavior: "instant" });
  }, [fit, leaves, cols]);

  const turnTo = (to: number) =>
    track.current?.scrollTo({ left: to * track.current.clientWidth, behavior: "smooth" });
  const onScroll = () => {
    const box = track.current;
    if (!box || !fit) return;
    const at = Math.round(box.scrollLeft / box.clientWidth);
    if (at !== leaf) setFirst(at * each);
  };

  return (
    <div className={cn("pager", className)}>
      <div ref={track} className="pager-track" onScroll={onScroll}>
        {fit
          ? Array.from({ length: leaves }, (_, i) => (
              <ul
                // biome-ignore lint/suspicious/noArrayIndexKey: a leaf is its place in the list
                key={i}
                className="pager-leaf"
                data-short={short || undefined}
                inert={i !== leaf}
                style={{
                  gap: `${gap}rem`,
                  padding: `${EDGE}rem`,
                  gridAutoFlow: down ? "column" : "row",
                  gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                  gridTemplateRows: `repeat(${rows}, minmax(0, ${short ? height : height * STRETCH}rem))`,
                }}
              >
                {Math.abs(i - leaf) <= 1
                  ? items
                      .slice(i * each, (i + 1) * each)
                      .map((item) => <li key={idOf(item)}>{children(item)}</li>)
                  : null}
              </ul>
            ))
          : null}
      </div>
      <nav className="pager-nav" aria-label="Pages" data-one={leaves === 1 || undefined}>
        <Button
          variant="ghost"
          size="icon-lg"
          aria-label="Earlier page"
          disabled={leaf === 0}
          onClick={() => turnTo(leaf - 1)}
        >
          <ChevronLeftIcon />
        </Button>
        <span className="tnum" aria-live="polite">
          {leaf + 1} of {leaves}
        </span>
        <Button
          variant="ghost"
          size="icon-lg"
          aria-label="Next page"
          disabled={leaf === leaves - 1}
          onClick={() => turnTo(leaf + 1)}
        >
          <ChevronRightIcon />
        </Button>
      </nav>
    </div>
  );
}
