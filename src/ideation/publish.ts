import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import type { PageCheck } from "./page-check.ts";
import { type IdeationStore, ideationsDir } from "./store.ts";

/**
 * The one way a page becomes visible: it passes the check, it is copied into
 * data/ideations/<id>/ with its picture, and only then is the row marked
 * ready. The kitchen host serves nothing that is not ready, so a page that
 * failed its check, or a build that died halfway, can never reach anyone.
 */

export type PublishDeps = {
  store: IdeationStore;
  dataDir: string;
  /** The kitchen host's public origin ([shelf] origin), "" if none. */
  origin: string;
  check: (html: string) => Promise<PageCheck>;
  /** A purpose-made, reviewed link card in place of the phone screenshot. */
  card?: { image: Buffer; icon: Buffer; description: string; alt: string; sourceHtml: string };
};

export type PublishResult = { ok: true; url: string | null } | { ok: false; problems: string[] };

function attr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * The tags iMessage reads to draw the link as a card with a picture, added
 * when the page has none of its own. Title and pitch are the ideation's.
 */
export function withPreviewTags(
  html: string,
  p: {
    title: string;
    description: string;
    imageUrl: string | null;
    card?: { url: string; width: number; height: number; alt: string };
  },
): string {
  if (/<meta[^>]+property=["']og:/i.test(html)) return html;
  const card = p.card;
  const tags = [
    `<meta property="og:title" content="${attr(p.title)}">`,
    `<meta property="og:description" content="${attr(p.description)}">`,
    p.imageUrl ? `<meta property="og:image" content="${attr(p.imageUrl)}">` : "",
    ...(card && p.imageUrl
      ? [
          `<meta property="og:image:secure_url" content="${attr(p.imageUrl)}">`,
          '<meta property="og:image:type" content="image/jpeg">',
          `<meta property="og:image:width" content="${card.width}">`,
          `<meta property="og:image:height" content="${card.height}">`,
          `<meta property="og:image:alt" content="${attr(card.alt)}">`,
          `<meta property="og:url" content="${attr(card.url)}">`,
          '<meta property="og:type" content="website">',
          '<meta property="og:site_name" content="Edmund">',
          `<link rel="canonical" href="${attr(card.url)}">`,
          `<link rel="apple-touch-icon" sizes="180x180" href="${attr(card.url)}icon.png">`,
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n");
  if (card && /<title>/i.test(html)) return html.replace(/<title>/i, () => `${tags}\n<title>`);
  return /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, () => `${tags}\n</head>`)
    : `${tags}\n${html}`;
}

/** A page and its pictures may be larger than a text file is allowed to get. */
const WHOLE_PAGE = { maxBytes: Number.POSITIVE_INFINITY };

export async function publishIdeation(
  deps: PublishDeps,
  id: string,
  htmlPath: string,
  nowMs = Date.now(),
): Promise<PublishResult> {
  const row = deps.store.get(id);
  if (!row) return { ok: false, problems: [`there is no ideation ${id}.`] };
  if (row.status !== "building") {
    return {
      ok: false,
      problems: [`ideation ${id} is ${row.status}, not waiting to be published.`],
    };
  }
  if (!existsSync(htmlPath)) return { ok: false, problems: [`there is no file at ${htmlPath}.`] };

  const origin = deps.origin.replace(/\/+$/, "");
  const url = origin ? `${origin}/i/${id}/` : null;
  const source = readFileSync(htmlPath, "utf8");

  if (deps.card) {
    if (
      !url?.startsWith("https://") ||
      deps.card.sourceHtml !== source ||
      /<meta[^>]+property=["']og:/i.test(source)
    )
      return { ok: false, problems: ["The reviewed link preview and page must match."] };
    const info = await new Bun.Image(deps.card.image).metadata();
    if (info.format !== "jpeg" || info.width !== 1200 || info.height !== 630)
      return { ok: false, problems: ["A 1200 × 630 JPEG is required for the link preview."] };
    const icon = await new Bun.Image(deps.card.icon).metadata();
    if (icon.format !== "png" || icon.width !== 180 || icon.height !== 180)
      return { ok: false, problems: ["A 180 × 180 PNG is required for the icon."] };
  }
  const html = withPreviewTags(source, {
    title: row.title,
    description: deps.card?.description ?? row.pitch,
    imageUrl: url ? `${url}thumb.jpg` : null,
    card: deps.card && url ? { url, width: 1200, height: 630, alt: deps.card.alt } : undefined,
  });
  if (deps.card && Buffer.byteLength(html) > 1_000_000)
    return {
      ok: false,
      problems: ["This recap is too large for Messages. Use smaller project images."],
    };
  const check = await deps.check(html);
  if (!check.ok) return { ok: false, problems: check.problems };

  const dir = join(ideationsDir(deps.dataDir), id);
  mkdirSync(dir, { recursive: true });
  const image = deps.card?.image ?? check.screenshot;
  if (image) atomicWriteFileSync(join(dir, "thumb.jpg"), image, WHOLE_PAGE);
  if (deps.card) atomicWriteFileSync(join(dir, "icon.png"), deps.card.icon, WHOLE_PAGE);
  atomicWriteFileSync(join(dir, "index.html"), html, WHOLE_PAGE);
  if (!deps.store.markReady(id, nowMs, url)) {
    return { ok: false, problems: [`ideation ${id} stopped waiting while it was checked.`] };
  }
  return { ok: true, url };
}
