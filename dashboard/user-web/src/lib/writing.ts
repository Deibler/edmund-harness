import { useEffect, useRef, useState } from "react";

/** A reply while it is being written: shown at an even pace, and never with half a mark in it. */

/** What has come and is not shown yet is caught up with in about this long. */
const BEHIND_MS = 260;
const LEAST_PER_MS = 0.03;

/** The end of the word at `at`, so no word is shown in part and then moved to the next line. */
function wordEnd(text: string, at: number): number {
  const next = text.slice(at).search(/\s/);
  return next < 0 ? text.length : at + next;
}

/** Text comes in lumps. This gives it out evenly, a moment behind at the most. */
export function useEvenly(text: string): string {
  const [shown, setShown] = useState(text.length);
  const all = useRef(text);
  const at = useRef(text.length);
  all.current = text;
  const behind = shown < text.length;
  useEffect(() => {
    if (!behind) return;
    let last = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const left = all.current.length - at.current;
      at.current += Math.max(left / BEHIND_MS, LEAST_PER_MS) * (now - last);
      last = now;
      setShown(wordEnd(all.current, Math.min(Math.floor(at.current), all.current.length)));
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [behind]);
  return text.slice(0, shown);
}

/** Without a last bullet that has nothing after it, as a reply stopped midway can end. */
export const withoutEmptyBullet = (text: string): string => text.replace(/\n\s*[-*+]\s*$/, "");

const count = (text: string, mark: RegExp): number => text.match(mark)?.length ?? 0;

/**
 * Closes what the last lines have opened. Bold is bold from its first word, a
 * link is its words until its address is whole, and a table waits until its
 * columns are known.
 */
export function closeMarks(written: string): string {
  if (count(written, /^\s*```/gm) % 2 === 1) return written;
  const text = withoutEmptyBullet(written);
  const from = text.lastIndexOf("\n\n") + 1;
  let tail = text.slice(from);
  if (/^\s*\|[^\n]*(\n[\s|:-]*)?$/.test(tail)) return text.slice(0, from);
  if (count(tail, /`/g) % 2 === 1) return `${text.slice(0, from)}${tail}\``;
  tail = tail.replace(/!?\[([^\]\n]*)(\](\([^)\s]*)?)?$/, "$1").replace(/(^|\s)[*_]+$/, "$1");
  if (count(tail, /\*\*/g) % 2 === 1) tail = `${tail.replace(/\*$/, "")}**`;
  const single = tail.replace(/\*\*/g, "").replace(/^\s*\*\s/gm, "");
  if (count(single, /\*/g) % 2 === 1) tail += "*";
  return text.slice(0, from) + tail;
}
