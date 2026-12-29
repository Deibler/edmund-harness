/** Bundles and brand art: one address for each file, and no way out of their folder. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portalStaticRoutes } from "../dashboard/server/routes/portalStatic.ts";

let dir: string;
let app: ReturnType<typeof portalStaticRoutes>;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-static-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-abc.js"), "1");
  writeFileSync(join(dir, "secret.txt"), "no");
  writeFileSync(join(dir, "logo.png"), "png");
  app = portalStaticRoutes({ distDir: dir, mediaDir: dir });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const status = async (path: string) => (await app.request(path)).status;

test("a file is served at its own name", async () => {
  expect(await status("/portal/assets/index-abc.js")).toBe(200);
  expect(await status("/brand/logo.png")).toBe(200);
});

test("and at no other: a name with a slash in it is refused", async () => {
  for (const before of ["x%2F", "x%2f", "%2F", "a%2Fb%2F", ".%2F"]) {
    expect(await status(`/portal/assets/${before}index-abc.js`)).toBe(404);
    expect(await status(`/brand/${before}logo.png`)).toBe(404);
  }
  expect(await status("/portal/assets/..%2Fsecret.txt")).toBe(404);
  expect(await status("/portal/assets/%2E%2E")).toBe(404);
});
