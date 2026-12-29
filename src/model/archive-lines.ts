/** A settled entry as a file holds it: date, status, name, note
 * (`src/persona/settled.ts` writes it; the prompt's layer has to read the name). */
export const SETTLED_LINE_RE =
  /^- \*\*(\d{4}-\d{2}-\d{2})\*\* — \[([a-z ]+)\] ([^:\n]{2,80}): (.+)$/;

/** Only a move for space is proof that a missing line still holds. The
 * earlier size gate used "## Archived YYYY-MM-DD". Retraction wins if a
 * line occurs under more than one heading. */
export function archiveProvenance(body: string, includeLegacy = false) {
  const kept = new Set<string>();
  const revoked = new Set<string>();
  // Legacy archives also contain dated bullets before the first H2.
  let section: Set<string> | null = includeLegacy ? kept : null;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (/^##\s/.test(line)) {
      section = /(?:\(archived \d{4}-\d\d-\d\d\)|^## Archived \d{4}-\d\d-\d\d)$/i.test(line)
        ? kept
        : /\(superseded by a later conversation /.test(line)
          ? revoked
          : null;
    } else if (line) section?.add(line);
  }
  for (const line of revoked) kept.delete(line);
  return { kept, revoked };
}
