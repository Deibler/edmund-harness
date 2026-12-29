import type { Page } from "./address";
import { go } from "./place";
import { createStore, useStore } from "./store";

/** What stands over the page: the menu on a phone, and the search. Anything to read has a page. */
type Ui = {
  /** The menu, where it slides over the page. */
  menu: boolean;
  search: boolean;
  /** Being shown around. */
  tour: boolean;
};
const CLEAR: Omit<Ui, "tour"> = { menu: false, search: false };

export const ui = createStore<Ui>({ ...CLEAR, tour: false });
export const useUi = <P>(pick: (s: Ui) => P): P => useStore(ui, pick);

/** Nothing over the page: on the way somewhere, or when it is hidden. */
export const clearUi = () => ui.set(CLEAR);
addEventListener("popstate", clearUi);

export function show(page: Page, id: string | null = null): void {
  clearUi();
  go(page, id);
}
