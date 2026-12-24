import { cover } from "../state/cover";
import { ui } from "../state/ui";

const MAC = /Mac|iP/.test(navigator.platform);

/** What the menu shows beside Search. */
export const SHORTCUT = MAC ? "⌘K" : "Ctrl K";

/** The same keys open search and put it away. Returns how to stop listening. */
export function listenForSearch(): () => void {
  const pressed = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== "k" || !(MAC ? e.metaKey : e.ctrlKey) || e.altKey) return;
    e.preventDefault();
    if (e.repeat || cover.get().covered) return;
    ui.set({ search: !ui.get().search });
  };
  addEventListener("keydown", pressed);
  return () => removeEventListener("keydown", pressed);
}
