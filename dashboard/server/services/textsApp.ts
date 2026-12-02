import { resolve } from "node:path";

/**
 * The app bundle [dashboard].texts_app names, as an absolute path, or null
 * when nothing usable is configured. Only an `.app` bundle is accepted:
 * the value is handed to `open -a`, and a config key must not become a way
 * to launch an arbitrary file.
 */
export function textsAppPath(configured: string, home: string): string | null {
  const raw = configured.trim();
  if (!raw) return null;
  const expanded = raw === "~" || raw.startsWith("~/") ? `${home}${raw.slice(1)}` : raw;
  if (!expanded.startsWith("/")) return null;
  const path = resolve(expanded);
  return path.endsWith(".app") ? path : null;
}
