import { createStore, useStore } from "./store";

/** Choices kept in this browser. Nothing from the conversation is ever stored here. */

export type Theme = "system" | "light" | "dark";

type Preferences = {
  theme: Theme;
  /** Cover the page whenever the window is left. */
  hideOnLeave: boolean;
  /** The menu, where it stands beside the conversation. */
  rail: boolean;
  /** The agents at work, where they stand beside the conversation. */
  side: boolean;
};

const KEY = "preferences";
const DEFAULTS: Preferences = { theme: "system", hideOnLeave: false, rail: true, side: true };

function saved(): Preferences {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as object) };
  } catch {
    return DEFAULTS;
  }
}

const store = createStore(saved());
const systemDark = matchMedia("(prefers-color-scheme: dark)");

function applyTheme(): void {
  const { theme } = store.get();
  const dark = theme === "dark" || (theme === "system" && systemDark.matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function startPreferences(): void {
  applyTheme();
  systemDark.addEventListener("change", applyTheme);
}

export function setPreference(change: Partial<Preferences>): void {
  store.set(change);
  applyTheme();
  try {
    localStorage.setItem(KEY, JSON.stringify(store.get()));
  } catch {
    // Private browsing: it lasts as long as the page does.
  }
}

export const preferences = () => store.get();
export const usePreference = <K extends keyof Preferences>(key: K): Preferences[K] =>
  useStore(store, (p) => p[key]);
