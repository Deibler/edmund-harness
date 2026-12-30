/**
 * The household's names and words, given to the transcriber as a hint.
 *
 * Read from this machine's configuration each time, never written into code.
 * Only the local recognizer is given them.
 */

import type { Config } from "../../../src/config/config.ts";
import { mirrorConfig } from "../config.ts";

const MAX_HINT_CHARS = 400;

export function householdWords(config: Config): string[] {
  const names = [
    config.owner?.name ?? "",
    ...(config.contacts ?? []).map((contact) => contact.name ?? ""),
  ];
  const first = names.map((name) => name.trim().split(/\s+/)[0] ?? "");
  const own = mirrorConfig(config)?.vocabulary ?? [];
  return [...new Set([...own, ...first].map((word) => word.trim()).filter(Boolean))];
}

export function householdHint(config: Config): string {
  const lead = "Voice commands to Edmund, a smart mirror assistant.";
  const words = householdWords(config);
  if (words.length === 0) return lead;
  let hint = `${lead} Household words:`;
  for (const word of words) {
    if (hint.length + word.length + 2 > MAX_HINT_CHARS) break;
    hint += ` ${word},`;
  }
  return hint.replace(/,$/, ".");
}
