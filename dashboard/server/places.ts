import { resolve } from "node:path";

/** Where the dashboard finds what it serves. */
export const REPO_ROOT = resolve(import.meta.dir, "../..");
export const WEB_DIST = resolve(REPO_ROOT, "dashboard/web/dist");
/** The USER portal SPA (bun run portal:build). Served on both listeners. */
export const PORTAL_DIST = resolve(REPO_ROOT, "dashboard/user-web/dist");
export const BRAND_MEDIA = resolve(REPO_ROOT, "dashboard/web/media");
