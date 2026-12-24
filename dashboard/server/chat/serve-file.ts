import { statSync } from "node:fs";
import { extname } from "node:path";
import type { Context } from "hono";
import { kindOf, mimeOf } from "../services/fileTypes.ts";
import type { PreviewSize, Previews } from "./previews.ts";
import { lookInSheet } from "./sheet-look.ts";
import { isSheet } from "./sheet.ts";

/**
 * Hand a file to the browser without trusting what is in it.
 *
 * Edmund writes pages and people send anything, and all of it is served from
 * the conversation's own address. So a file is shown only as a type known to
 * be safe to show, and anything that could run is cut off from the site. A
 * page he made runs its scripts in a sandbox with no origin and no cookie, and
 * can load nothing. It is not sealed: a browser lets any script open a direct
 * connection (WebRTC), so what is written in a page can still be sent out by
 * it. That is why a page anybody else made is shown without its scripts, and
 * why neither opens but in a frame of ours, which it cannot leave.
 * Everything else is a download.
 */

const SEALED = "default-src 'none'; sandbox; frame-ancestors 'self'";
const STILL_PAGE = [
  "sandbox",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "frame-ancestors 'self'",
].join("; ");
const PAGE = `${STILL_PAGE.replace("sandbox", "sandbox allow-scripts")}; script-src 'unsafe-inline'`;

const TEXT = new Set([".txt", ".md", ".csv", ".tsv", ".json", ".log", ".xml", ".yaml", ".yml"]);

/** Loaded by the page itself, over and over; anything else is a file being read. */
const PIECES = new Set(["image", "video", "audio"]);

export type ServedFile = { path: string; name: string; sessionKey: string; fromEdmund: boolean };
type Showing = { type: string; policy: string };

function showing(path: string, fromEdmund: boolean, into: string | null): Showing | null {
  const ext = extname(path).toLowerCase();
  if (kindOf(path) !== "other") return { type: mimeOf(path), policy: SEALED };
  if (TEXT.has(ext)) return { type: "text/plain; charset=utf-8", policy: SEALED };
  if (ext === ".html" || ext === ".htm") {
    if (into !== "iframe") return null;
    return { type: "text/html; charset=utf-8", policy: fromEdmund ? PAGE : STILL_PAGE };
  }
  // A browser's own viewer will not open inside a sandbox; it runs apart from the page already.
  if (ext === ".pdf") return { type: "application/pdf", policy: "frame-ancestors 'self'" };
  return null;
}

/** `bytes=a-b` against a size: null for no range, "bad" for one it cannot meet. */
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null | "bad" {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? "bad" : { start, end };
}

export type ServeOptions = { size?: PreviewSize; download?: boolean; cells?: boolean };

export async function serveFile(
  req: Request,
  previews: Previews,
  file: ServedFile,
  opts: ServeOptions = {},
): Promise<Response> {
  if (opts.cells && isSheet(file.name)) {
    const sheets = await lookInSheet(file.sessionKey, file.path);
    return sheets
      ? Response.json({ sheets }, { headers: { "Cache-Control": "no-store" } })
      : Response.json({ error: "This one has to be downloaded to be read." }, { status: 415 });
  }
  const path = opts.size ? await previews.of(file.sessionKey, file.path, opts.size) : file.path;
  const { size, mtimeMs } = statSync(path);
  const into = req.headers.get("sec-fetch-dest");
  const shown = opts.download ? null : showing(path, file.fromEdmund, into);
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    // Signed out means signed out. A picture is kept by the browser and asked about
    // every time; a file being read is not kept, or Back would open it again.
    "Cache-Control": PIECES.has(into ?? "") ? "private, no-cache" : "no-store",
    ETag: `"${Math.round(mtimeMs).toString(36)}-${size.toString(36)}"`,
    "Content-Type": shown?.type ?? "application/octet-stream",
    "Content-Security-Policy": shown?.policy ?? SEALED,
    "Content-Disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "X-Frame-Options": "SAMEORIGIN",
  });
  if (req.headers.get("if-none-match") === headers.get("ETag")) {
    return new Response(null, { status: 304, headers });
  }
  const range = parseRange(req.headers.get("range"), size);
  if (range === "bad") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (!range) return new Response(Bun.file(path), { headers });
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  return new Response(Bun.file(path).slice(range.start, range.end + 1), { status: 206, headers });
}

/** `?size=`, `?download=1` and `?cells=1`, for anything that serves a file. */
export function serveOptions(c: Context): ServeOptions {
  const size = c.req.query("size");
  return {
    size: size === "small" || size === "large" ? size : undefined,
    download: c.req.query("download") === "1",
    cells: c.req.query("cells") === "1",
  };
}
