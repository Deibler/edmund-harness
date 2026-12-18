import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Config } from "../config/config.ts";
import { subjectBudgetBytes } from "../model/context.ts";
import { snapshotPathFor, subjectForTurn } from "../model/subject-freeze.ts";
import { GROUP_READ_HINT, PERSON_READ_HINT } from "../model/system-prompt.ts";
import { subjectPathForSession } from "../persona/after-compaction.ts";
import { isGroupSession } from "../sessions/key.ts";
import { chunkMarkdownDoc, docTitle } from "./chunker.ts";

export type ProfileChunks = Map<string, { source: string; hidden: string }>;

/** Use the indexer's exact chunk boundaries. Sequence numbers alone are
 * unstable after edits, so the retrieved text must also match the live file. */
export function unshownProfileChunks(
  name: string,
  body: string,
  group: boolean,
  visible: string,
): ProfileChunks {
  const chunks: ProfileChunks = new Map();
  if (body.trim() === visible.trim()) return chunks;
  const shown = new Set(visible.split("\n").map((l) => l.trim()));
  for (const chunk of chunkMarkdownDoc(docTitle(body, name), body)) {
    const [heading, ...lines] = chunk.text.split("\n");
    const missing = lines.filter((l) => l.trim() && !l.startsWith("# ") && !shown.has(l.trim()));
    if (missing.length) {
      chunks.set(`${group ? "group" : "person"}:${name}#${chunk.seq}`, {
        source: chunk.text,
        hidden: [heading, ...missing].join("\n"),
      });
    }
  }
  return chunks;
}

export function recallableProfile(
  sessionKey: string,
  config: Config,
  state: { warm: boolean; personaChanged: boolean; resumedSinceMs?: number },
): ProfileChunks | undefined {
  try {
    const path = subjectPathForSession(sessionKey);
    if (!path) return;
    const group = isGroupSession(sessionKey);
    const body = readFileSync(path, "utf8");
    // Preview the runner’s snapshot choice without consuming any additions.
    const view = subjectForTurn({
      snapshotPath: snapshotPathFor(config.paths.data_dir, sessionKey),
      livePath: path,
      liveBody: body.trim(),
      budgetBytes: subjectBudgetBytes(group, config),
      readHint: group ? GROUP_READ_HINT : PERSON_READ_HINT,
      ...state,
      preview: true,
    });
    return unshownProfileChunks(
      basename(path),
      body,
      group,
      [view.text, view.notesBlock, ...(view.previousNotes ?? [])].join("\n"),
    );
  } catch {
    return;
  }
}
