import { join, relative, resolve } from "node:path";
import type { IntegrationRuntime, IntegrationRuntimeContext } from "../../src/integrations/host.ts";
import { sandboxDir } from "../../src/persona/sandbox.ts";
import { closedToBlocked } from "../../src/sessions/blocked.ts";
import { withAccessLog } from "../../src/util/access-log.ts";
import { every } from "../../src/util/every.ts";
import { log } from "../../src/util/log.ts";
import { registerMount, unregisterMount } from "../../src/web/mounts.ts";
import { uploadHandler } from "./src/server.ts";
import { type Arrived, CHUNK_BYTES, Uploads, knownSessions, sessionForToken } from "./src/store.ts";

/** Files that finish within this long of each other wake the chat once. */
const QUIET_MS = 20_000;
const SWEEP_EVERY_MS = 6 * 3_600_000;
const ABANDONED_AFTER_MS = 3 * 24 * 3_600_000;

/**
 * The upload page's daemon runtime: a loopback server mounted at /upload/ on
 * the public host, and a wake-up in the chat when files have arrived.
 */
export function startUploads(ctx: IntegrationRuntimeContext): IntegrationRuntime {
  const dataDir = resolve(process.env.EDMUND_DATA_DIR ?? ctx.config.paths.data_dir);
  const uploads = new Uploads(dataDir, (session) => join(sandboxDir(session), "uploads"));

  const waiting = new Map<string, { files: Arrived[]; timer: ReturnType<typeof setTimeout> }>();
  const tell = (session: string) => {
    const w = waiting.get(session);
    if (!w) return;
    clearTimeout(w.timer);
    waiting.delete(session);
    ctx.fireSystemEvent(session, notice(session, w.files));
  };
  const arrived = (file: Arrived) => {
    log.info("uploads", "file arrived", {
      session: file.sessionKey,
      name: file.name,
      bytes: file.bytes,
    });
    const w = waiting.get(file.sessionKey);
    if (w) clearTimeout(w.timer);
    const files = [...(w?.files ?? []), file];
    waiting.set(file.sessionKey, {
      files,
      timer: setTimeout(() => tell(file.sessionKey), QUIET_MS),
    });
  };

  const closed = closedToBlocked((url) =>
    sessionForToken(dataDir, url.pathname.split("/")[2] ?? ""),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A phone on a slow uplink can take a while over one piece.
    idleTimeout: 120,
    maxRequestBodySize: CHUNK_BYTES + 1024 * 1024,
    fetch: withAccessLog({ name: "uploads", closed }, uploadHandler(dataDir, uploads, arrived)),
  });
  const port = server.port ?? 0;
  registerMount(dataDir, "/upload/", port);
  const sweep = every(SWEEP_EVERY_MS, "sweep uploads", () =>
    uploads.sweep(knownSessions(dataDir), ABANDONED_AFTER_MS),
  );
  log.info("uploads", "upload page listening", { port });

  return {
    stop: () => {
      clearInterval(sweep);
      // Files that arrived just before a restart are still announced.
      for (const session of [...waiting.keys()]) tell(session);
      server.stop(true);
      unregisterMount(dataDir, "/upload/");
    },
  };
}

function notice(session: string, files: Arrived[]): string {
  const root = sandboxDir(session);
  const size = (b: number) =>
    b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.max(0.1, b / 1e6).toFixed(1)} MB`;
  const lines = files.map(
    (f) => `  ${relative(root, f.path)} (${size(f.bytes)}, ${f.type || "unknown type"})`,
  );
  return [
    `[Upload page] ${files.length === 1 ? "A file" : `${files.length} files`} arrived through this chat's upload link, at full size (not through iMessage):`,
    ...lines,
    "Paths are relative to this chat's sandbox. Look before you describe anything: Read a photo, ffprobe or analyze_video a video. If the person already said what these are for, carry on with that; otherwise tell them in one short line what arrived.",
  ].join("\n");
}
