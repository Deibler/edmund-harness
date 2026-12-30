import { existsSync } from "node:fs";
import { join } from "node:path";

/** What a link to one of the pages people open says of itself where it is sent. */

type Preview = {
  /** The page built for it (dashboard/user-web). */
  built: "chat.html" | "group.html" | "index.html";
  title: string;
  about: string;
  /** Its address on the site. */
  picture: string;
  /** The picture in words, for whoever does not see it. */
  shows: string;
};

const FIELD = "The name Edmund over a field to write to him in.";

/** Whoever has the link's address can read it, so none of it is about the person. A
 *  link to a job has a title and a line that were written to be read by anyone. */
type Own = Pick<Preview, "title" | "about"> & Partial<Pick<Preview, "picture" | "shows">>;

const PREVIEWS = {
  site: {
    built: "chat.html",
    title: "Edmund",
    about: "Your conversation with Edmund, on your computer as well as in Messages.",
    picture: "/brand/card.jpg",
    shows: FIELD,
  },
  invitation: {
    built: "chat.html",
    title: "Your conversation with Edmund",
    about: "Pick up where you left off, on this device. The link works once.",
    picture: "/brand/card-open.jpg",
    shows: "Pick up where you left off.",
  },
  group: {
    built: "group.html",
    title: "What Edmund is working on",
    about: "Everything he is doing for the group, as it happens.",
    picture: "/brand/card.jpg",
    shows: FIELD,
  },
  portal: {
    built: "index.html",
    title: "Your page with Edmund",
    about: "What Edmund has made for you, what is coming up, and your account.",
    picture: "/brand/card.jpg",
    shows: FIELD,
  },
} satisfies Record<string, Preview>;

/** The size every picture is made in (dashboard/web/media/brand.md). */
const [WIDTH, HEIGHT] = [1200, 630];

/** Read by Messages, Teams, Slack and the rest. They need whole addresses. */
function tagsFor({ title, about, picture, shows }: Preview, origin: string, path?: string): string {
  const image = `${origin}${picture}`;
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
  return tags
    .map(([kind, key, value]) => `<meta ${kind}="${key}" content="${attribute(value)}" />`)
    .join("");
}

/** Part of it was written by a model. */
const attribute = (text: string) =>
  text.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);

/**
 * A built page with its preview, or null when it has not been built. `path` is
 * said only where the address is the same for everyone: a portal's is a key.
 */
export async function pageWithPreview(p: {
  distDir: string;
  page: keyof typeof PREVIEWS;
  origin: string;
  path?: string;
  /** What a link to a job says in place of the page's own words. */
  job?: Own;
}): Promise<string | null> {
  const preview = { ...PREVIEWS[p.page], ...p.job };
  const built = join(p.distDir, preview.built);
  if (!existsSync(built)) return null;
  const html = await Bun.file(built).text();
  return html.replace("</head>", () => `${tagsFor(preview, p.origin, p.path)}</head>`);
}
