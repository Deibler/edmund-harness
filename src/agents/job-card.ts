import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Chrome } from "../util/chrome.ts";
import { log } from "../util/log.ts";
import type { JobPicture } from "../webchat/wire.ts";

/**
 * The picture a link to a job is shown with in Messages: the website's own
 * card page (dashboard/user-web/src/card), opened in a window nobody sees and
 * photographed. The page is read from the build, so it is drawn the same
 * whether or not the site is up. It took 0.6 to 1.1 s (12 pictures, 2026-12-29).
 */

const BUILT = resolve(import.meta.dir, "../../dashboard/user-web/dist");
/** A window this size, at this many dots to the pixel, is 1200 by 630. */
const VIEW = { width: 640, height: 336, deviceScaleFactor: 1.875, mobile: false };
/** Some apps show no picture over 300 KB; at this it is 60 at most. */
const QUALITY = 82;
const GIVE_UP_MS = 20_000;

/** The letters are there, and the cloth has been laid behind them. */
const DRAWN = `document.fonts.ready.then(() => new Promise((done) => {
  let frames = 0;
  const next = () => (++frames < 8 ? requestAnimationFrame(next) : done(!!document.querySelector(".card-team")));
  next();
}))`;

/** A JPEG, or null where it cannot be drawn: the link then has the site's own picture. */
export async function drawJobCard(
  picture: JobPicture,
  distDir: string = BUILT,
): Promise<Buffer | null> {
  if (!Chrome.available() || !existsSync(join(distDir, "card.html"))) return null;
  const started = Date.now();
  try {
    const jpeg = await draw(distDir, picture);
    log.info("webchat", "drew the picture of a job's link", {
      ms: Date.now() - started,
      bytes: jpeg.length,
    });
    return jpeg;
  } catch (err) {
    log.warn("webchat", "a job's link has no picture of its own", { err: (err as Error).message });
    return null;
  }
}

async function draw(distDir: string, picture: JobPicture): Promise<Buffer> {
  const chrome = await Chrome.launch({ gl: true });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fromBuild(distDir) });
  const over = setTimeout(() => void chrome.close(), GIVE_UP_MS);
  try {
    const tab = await chrome.tab();
    await tab.ask("Emulation.setDeviceMetricsOverride", VIEW);
    await tab.ask("Page.enable");
    const loaded = tab.heard("Page.loadEventFired", GIVE_UP_MS);
    const what = encodeURIComponent(JSON.stringify(picture));
    await tab.ask("Page.navigate", { url: `${server.url}portal/card.html?job#${what}` });
    if (!(await loaded)) throw new Error("the card page did not load");
    const { result } = (await tab.ask("Runtime.evaluate", {
      expression: DRAWN,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: boolean } };
    if (!result?.value) throw new Error("the card page drew nothing");
    const shot = await tab.ask("Page.captureScreenshot", { format: "jpeg", quality: QUALITY });
    if (typeof shot.data !== "string") throw new Error("no picture came back");
    return Buffer.from(shot.data, "base64");
  } finally {
    clearTimeout(over);
    server.stop(true);
    await chrome.close();
  }
}

/** The card page and its assets, and nothing else that lies beside them. */
const fromBuild = (distDir: string) => (req: Request) => {
  const { pathname } = new URL(req.url);
  const path = pathname.startsWith("/portal/assets/")
    ? join(distDir, "assets", basename(pathname))
    : pathname === "/portal/card.html"
      ? join(distDir, "card.html")
      : null;
  return path && existsSync(path)
    ? new Response(Bun.file(path))
    : new Response("", { status: 404 });
};
