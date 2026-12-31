import { portalIdeas } from "../../../src/ideation/portal.ts";
import { kindOf } from "../services/fileTypes.ts";
import { attachmentUrl } from "./attachments.ts";
import type { Conversation } from "./conversation.ts";
import type { ChatParts } from "./parts.ts";
import { websiteFileUrl } from "./timeline.ts";
import type { LibraryItem } from "./types.ts";

/**
 * What Edmund made for a person and what they sent him.
 *
 * The files are the ones that changed hands in the conversation, in Messages
 * or here. His folder for a person is not that list: it holds everything he
 * worked with on the way, 414,000 files for one conversation, nearly all of
 * them frames of video, and reading it took nine seconds.
 */

const SHOWN = 600;

const kindOfFile = (name: string) => {
  const kind = kindOf(name);
  return kind === "other" ? "file" : kind;
};

/** The same file sent again is one file, as it was last sent. */
function once(items: LibraryItem[]): LibraryItem[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    const same = `${i.origin}/${i.name}/${i.bytes}`;
    return !seen.has(same) && seen.add(same);
  });
}

export async function listLibrary(p: ChatParts, of: Conversation): Promise<LibraryItem[]> {
  const { deps, attachments } = p;
  const latest = attachments.latest(of, SHOWN);
  const here = await attachments.here(of, latest);
  const texted = latest.flatMap((f): LibraryItem[] => {
    if (!here.has(f.id)) return [];
    const { name, bytes, atMs } = f;
    const origin = f.fromEdmund ? "made" : "sent";
    const url = attachmentUrl(f.id);
    return [{ id: url, name, kind: kindOfFile(name), origin, bytes, atMs, url }];
  });
  const written = deps.store.withFiles(of.sessionKey, SHOWN).flatMap((m) =>
    m.files.map(({ name, bytes }, i): LibraryItem => {
      const url = websiteFileUrl(m.guid, i);
      const origin = m.fromMe ? "made" : "sent";
      return { id: url, name, kind: kindOfFile(name), origin, bytes, atMs: m.atMs, url };
    }),
  );
  const pages = portalIdeas(deps.dataDir, of.sessionKey).pages.map(
    (page): LibraryItem => ({
      id: page.url,
      name: page.title,
      kind: "page",
      origin: "made",
      bytes: null,
      atMs: page.readyMs,
      url: page.url,
    }),
  );
  return once([...texted, ...written, ...pages].sort((a, b) => b.atMs - a.atMs)).slice(0, SHOWN);
}
