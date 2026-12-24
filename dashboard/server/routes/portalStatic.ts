import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Hono } from "hono";

/**
 * Static files for the USER portal, mounted on both listeners:
 *   /portal/assets/<file>   the built SPA's hashed bundles (dashboard/user-web/dist)
 *   /brand/icon.png         the square mark (home-screen icon / favicon)
 *   /brand/logo.png         the wide wordmark
 *   /brand/card*.jpg        the pictures a link to the website is shown with
 * Nothing here is personal: bundles and brand art are the same for everyone,
 * so they need no token. Only a bare filename is honoured: `x%2Freal.js` is
 * refused, not read as `real.js`, or one file would have any number of
 * addresses and no cache in front of this machine would ever hold it.
 */
export function portalStaticRoutes(p: { distDir: string; mediaDir: string }): Hono {
  const app = new Hono();
  const assetsDir = resolve(p.distDir, "assets");
  const bare = (name: string) => basename(name) === name;

  app.get("/portal/assets/:file", (c) => {
    const name = c.req.param("file");
    const abs = join(assetsDir, name);
    if (!bare(name) || !abs.startsWith(assetsDir) || !existsSync(abs) || !statSync(abs).isFile()) {
      return c.text("not found", 404);
    }
    return new Response(Bun.file(abs), {
      headers: {
        // Vite names bundles by content hash, so they can be cached forever.
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  const brand: Record<string, string> = {
    "icon.png": join(p.mediaDir, "logo-small.png"),
    "logo.png": join(p.mediaDir, "logo.png"),
    "card.jpg": join(p.mediaDir, "card.jpg"),
    "card-open.jpg": join(p.mediaDir, "card-open.jpg"),
  };
  app.get("/brand/:file", (c) => {
    const abs = brand[c.req.param("file")];
    if (!abs || !existsSync(abs)) return c.text("not found", 404);
    return new Response(Bun.file(abs), {
      headers: {
        "Cache-Control": "public, max-age=86400",
        "Content-Type": abs.endsWith(".jpg") ? "image/jpeg" : "image/png",
        // Shown by whatever the link was sent in.
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    });
  });

  return app;
}
