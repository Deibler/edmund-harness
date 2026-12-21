import { uploadPage } from "./page.ts";
import { type Arrived, CHUNK_BYTES, type Uploads, sessionForToken } from "./store.ts";

/**
 * /upload/<token>/                    the page
 * POST /upload/<token>/start          {name, size, type, lastModified} -> {id, chunkBytes, have}
 * PUT  /upload/<token>/chunk/<id>/<i> one piece, raw bytes
 * POST /upload/<token>/finish/<id>    the file is whole: move it into place
 */
export function uploadHandler(
  dataDir: string,
  uploads: Uploads,
  onArrived: (file: Arrived) => void,
): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/upload\/([a-f0-9]{32})\/?(.*)$/);
    if (!m) return json({ error: "Not found" }, 404);
    const [, token, rest] = m as unknown as [string, string, string];

    if (rest === "" && (req.method === "GET" || req.method === "HEAD")) {
      if (!sessionForToken(dataDir, token)) return new Response("Not found", { status: 404 });
      return new Response(req.method === "HEAD" ? null : uploadPage(), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex",
        },
      });
    }
    if (rest === "start" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      return reply(uploads.start(token, body ?? {}));
    }
    const chunk = rest.match(/^chunk\/([a-f0-9]{24})\/(\d{1,7})$/);
    if (chunk && req.method === "PUT") {
      const declared = Number(req.headers.get("content-length") ?? 0);
      if (declared > CHUNK_BYTES) return json({ error: "That piece is too big." }, 413);
      const bytes = new Uint8Array(await req.arrayBuffer());
      return reply(uploads.put(token, chunk[1]!, Number(chunk[2]), bytes));
    }
    const finish = rest.match(/^finish\/([a-f0-9]{24})$/);
    if (finish && req.method === "POST") {
      const done = uploads.finish(token, finish[1]!);
      if ("error" in done) return reply(done);
      if (done.fresh) onArrived(done);
      return json({ name: done.name, bytes: done.bytes });
    }
    return json({ error: "Not found" }, 404);
  };
}

function reply(r: object): Response {
  if ("error" in r) {
    const { error, status } = r as { error: string; status: number };
    return json({ error }, status);
  }
  return json(r);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
