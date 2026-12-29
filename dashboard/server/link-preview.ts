import { existsSync } from "node:fs";
import { join } from "node:path";

/** What a link to one of the pages people open says of itself where it is sent. */

type Preview = {
  /** The page built for it (dashboard/user-web). */
  built: "chat.html" | "index.html";
  title: string;
  about: string;
  picture: string;
  /** The picture in words, for whoever does not see it. */
  shows: string;
};

const FIELD = "The name Edmund over a field to write to him in.";

/** None of it is about the person: whoever has the link's address can read it. */
const PREVIEWS = {
  site: {
    built: "chat.html",
    title: "Edmund",
    about: "Your conversation with Edmund, on your computer as well as in Messages.",
    picture: "card.jpg",
    shows: FIELD,
  },
  invitation: {
    built: "chat.html",
    title: "Your conversation with Edmund",
    about: "Pick up where you left off, on this device. The link works once.",
    picture: "card-open.jpg",
    shows: "Pick up where you left off.",
  },
  portal: {
    built: "index.html",
    title: "Your page with Edmund",
    about: "What Edmund has made for you, what is coming up, and your account.",
    picture: "card.jpg",
    shows: FIELD,
  },
} satisfies Record<string, Preview>;

/** The size every picture is made in (dashboard/web/media/brand.md). */
const [WIDTH, HEIGHT] = [1200, 630];

/** Read by Messages, Teams, Slack and the rest. They need whole addresses. */
function tagsFor({ title, about, picture, shows }: Preview, origin: string, path?: string): string {
  const image = `${origin}/brand/${picture}`;
  const tags: Array<[kind: "property" | "name", key: string, value: string]> = [
    ["name", "description", about],
    ["property", "og:type", "website"],
    ["property", "og:site_name", "Edmund"],
    ["property", "og:locale", "en_US"],
    ["property", "og:title", title],
    ["property", "og:description", about],
    ...(path ? [["property", "og:url", `${origin}${path}`] as ["property", string, string]] : []),
    ["property", "og:image", image],
    ["property", "og:image:type", "image/jpeg"],
    ["property", "og:image:width", String(WIDTH)],
    ["property", "og:image:height", String(HEIGHT)],
    ["property", "og:image:alt", shows],
    ["name", "twitter:card", "summary_large_image"],
    ["name", "twitter:title", title],
    ["name", "twitter:description", about],
    ["name", "twitter:image", image],
    ["name", "twitter:image:alt", shows],
  ];
  return tags.map(([kind, key, value]) => `<meta ${kind}="${key}" content="${value}" />`).join("");
}

/**
 * A built page with its preview, or null when it has not been built. `path` is
 * said only where the address is the same for everyone: a portal's is a key.
 */
export async function pageWithPreview(p: {
  distDir: string;
  page: keyof typeof PREVIEWS;
  origin: string;
  path?: string;
}): Promise<string | null> {
  const preview = PREVIEWS[p.page];
  const built = join(p.distDir, preview.built);
  if (!existsSync(built)) return null;
  const html = await Bun.file(built).text();
  return html.replace("</head>", () => `${tagsFor(preview, p.origin, p.path)}</head>`);
}
