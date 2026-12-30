import { useRoomOf } from "@/lib/room";
import { useMemo } from "react";
import type { Page } from "../state/address";
import { usePlace } from "../state/place";
import { usePreference } from "../state/preferences";
import { useWorking } from "./useWorking";

/**
 * Whether there is room for the agents beside what is on the page. They stand
 * in its empty margin and nothing makes way for them, so it is the page in
 * front that decides. All the measures are the theme's (theme.css).
 */

/** What is in the middle of a page, and how much of that is only padding, in rem. */
const MIDDLES: Partial<Record<Page, [name: string, padding: number]>> = {
  home: ["--board-width", 0],
  conversation: ["--reading-width", 3],
  task: ["--reading-width", 3],
  job: ["--reading-width", 3],
  agent: ["--reading-width", 3],
  said: ["--reading-width", 3],
};
const PAGE: [string, number] = ["--page-width", 4];

const measure = (name: string): number =>
  Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));

export type Beside = {
  /** Beside the page, or behind the button in the bar. Null when nobody is at work. */
  at: "beside" | "away" | null;
  /** How wide the middle of the page is, in rem. */
  middle: number;
};

export function useBeside(): Beside {
  const page = usePlace((s) => s.page);
  const menu = usePreference("rail");
  const wanted = usePreference("side");
  const { running } = useWorking();
  const { middle, least } = useMemo(() => {
    const [name, padding] = MIDDLES[page] ?? PAGE;
    const middle = measure(name) - padding;
    const margin = measure("--side-least") + measure("--side-gap");
    return { middle, least: middle + 2 * margin + (menu ? measure("--rail-width") : 0) };
  }, [page, menu]);
  const room = useRoomOf(least);
  return { middle, at: running === 0 ? null : room && wanted ? "beside" : "away" };
}
