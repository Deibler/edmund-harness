import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { nobodysPages } from "../sessions/blocked.ts";
import { withAccessLog } from "../util/access-log.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";
import type { StoredFile } from "./store.ts";
import type { About, LiveEvent } from "./wire.ts";

/**
 * The way from the website's server into the daemon.
 *
 * The site is served by the dashboard process and turns run in this one. This
 * listener is the join: loopback only, on whatever port is free, and it
 * answers only a caller holding the key it wrote to a file no other user of
 * this machine can read. The site's server decides who is asking and names
 * the conversation; nothing from the internet reaches here directly.
 */

const KEY_HEADER = "x-edmund-door";
const HEARTBEAT_MS = 15_000;
const NUDGE_MS = 3_000;

export type SubmitRequest = {
  sessionKey: string;
  /** The task it was written in; null for the conversation. */
  task: string | null;
  clientId: string;
  text: string;
  files: StoredFile[];
  /** The agent or topic it was written from. The site's server names it, never the browser. */
  about?: About | null;
};

export type SubmitResult = { ok: true; id: string } | { ok: false; status: number; error: string };

export type DoorHandlers = {
  submit: (req: SubmitRequest) => SubmitResult;
  /** Stop the turn running in a conversation, or in one of its tasks. */
  stop: (sessionKey: string, task: string | null) => boolean;
  follow: (sessionKey: string, listener: (event: LiveEvent) => void) => () => void;
  /** A browser signed in to the conversation. */
  signedIn: (sessionKey: string, label: string) => void;
};

const addressFile = (dataDir: string) => join(dataDir, "run", "webchat-door.json");

const door = {
  name: "webchat-door",
  closed: nobodysPages("only the website's server calls here, for people it has let in"),
};

export function openDoor(
  dataDir: string,
  handlers: DoorHandlers,
): { port: number; close: () => void } {
  const key = randomBytes(32).toString("hex");
  const expected = Buffer.from(key);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: withAccessLog(door, async (req: Request) => {
      const given = Buffer.from(req.headers.get(KEY_HEADER) ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return new Response("forbidden", { status: 403 });
      }
      return route(req, handlers);
    }),
  });
  const port = server.port!;
  atomicWriteFileSync(addressFile(dataDir), `${JSON.stringify({ port, key })}\n`);
  chmodSync(addressFile(dataDir), 0o600);
  return {
    port,
    close: () => {
      rmSync(addressFile(dataDir), { force: true });
      server.stop(true);
    },
  };
}

async function route(req: Request, handlers: DoorHandlers): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/live") {
    return liveResponse(url.searchParams.get("session") ?? "", handlers.follow, req.signal);
  }
  if (req.method !== "POST") return new Response("not found", { status: 404 });
  const body = (await req.json()) as Record<string, unknown>;
  const sessionKey = String(body.sessionKey ?? "");
  switch (url.pathname) {
    case "/submit": {
      const result = handlers.submit(body as SubmitRequest);
      return Response.json(result, { status: result.ok ? 200 : result.status });
    }
    case "/stop":
      return Response.json({
        stopped: handlers.stop(sessionKey, typeof body.task === "string" ? body.task : null),
      });
    case "/signed-in":
      handlers.signedIn(sessionKey, String(body.label ?? ""));
      return Response.json({ ok: true });
    default:
      return new Response("not found", { status: 404 });
  }
}

/** One conversation's events as newline-separated JSON, with a blank line as heartbeat. */
function liveResponse(
  sessionKey: string,
  follow: DoorHandlers["follow"],
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder();
  let leave = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (line: string) => {
        try {
          controller.enqueue(encoder.encode(`${line}\n`));
        } catch (err) {
          // Closed at the other end without a word. Thrown from the heartbeat's
          // timer this would end the daemon.
          log.warn("webchat", "a page's line to the daemon was gone", { err: String(err) });
          leave();
        }
      };
      const unfollow = follow(sessionKey, (event) => write(JSON.stringify(event)));
      const beat = every(HEARTBEAT_MS, "keep the page connected", () => write(""));
      leave = () => {
        clearInterval(beat);
        unfollow();
        leave = () => {};
      };
      signal.addEventListener("abort", () => leave(), { once: true });
    },
    cancel: () => leave(),
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
}

// --- the site's side ---

/** Calls through the door. Every one fails plainly when the daemon is not running. */
export class DoorClient {
  constructor(private readonly dataDir: string) {}

  private address(): { port: number; key: string } | null {
    try {
      const raw = JSON.parse(readFileSync(addressFile(this.dataDir), "utf8")) as {
        port?: unknown;
        key?: unknown;
      };
      return typeof raw.port === "number" && typeof raw.key === "string"
        ? { port: raw.port, key: raw.key }
        : null;
    } catch {
      return null;
    }
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response | null> {
    const at = this.address();
    if (!at) return null;
    try {
      return await fetch(`http://127.0.0.1:${at.port}${path}`, {
        ...init,
        headers: { [KEY_HEADER]: at.key, "Content-Type": "application/json" },
      });
    } catch {
      return null;
    }
  }

  async submit(req: SubmitRequest): Promise<SubmitResult> {
    const res = await this.call("/submit", { method: "POST", body: JSON.stringify(req) });
    if (!res)
      return { ok: false, status: 503, error: "Edmund is restarting. Try again in a moment." };
    return (await res.json()) as SubmitResult;
  }

  async stop(sessionKey: string, task: string | null): Promise<boolean> {
    const body = JSON.stringify({ sessionKey, task });
    const res = await this.call("/stop", { method: "POST", body });
    return res?.ok === true && ((await res.json()) as { stopped: boolean }).stopped;
  }

  /** Only a nudge: what is owed is written down, and the daemon finds it by itself. */
  async signedIn(sessionKey: string, label: string): Promise<void> {
    await this.call("/signed-in", {
      method: "POST",
      body: JSON.stringify({ sessionKey, label }),
      signal: AbortSignal.timeout(NUDGE_MS),
    });
  }

  /** A conversation's events until the daemon goes away or `signal` fires; null when it is not there. */
  async live(sessionKey: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array> | null> {
    const res = await this.call(`/live?session=${encodeURIComponent(sessionKey)}`, { signal });
    return res?.ok ? res.body : null;
  }
}
