/**
 * The watch's listener: where every worker's tool calls arrive.
 *
 * It answers on loopback only, and only a caller holding the watch's key
 * (address.ts). Two things come in from workers: a call about to run
 * (`/pre/<chat>`), answered with nothing to let it run or a refusal to stop
 * it, and a call that has run (`/post/<chat>`). A third path lets the
 * command line ask the running watch to do something (`/control`).
 *
 * An error anywhere in here answers "let it run". A worker waits on this for
 * every tool call it makes: the one thing this must never do is fail closed.
 */
import {
  type WatchAddress,
  announceWatch,
  lastWatchAddress,
  listenWhereLast,
  withdrawWatch,
} from "../security/watch/address.ts";
import { log } from "../util/log.ts";
import type { ToolCall, Watch } from "./service.ts";

type HookBody = {
  tool_name?: unknown;
  tool_input?: unknown;
  tool_use_id?: unknown;
  tool_response?: unknown;
};

function callOf(body: HookBody): ToolCall | null {
  if (typeof body.tool_name !== "string") return null;
  const input =
    body.tool_input && typeof body.tool_input === "object"
      ? (body.tool_input as Record<string, unknown>)
      : {};
  return {
    tool: body.tool_name,
    input,
    id: typeof body.tool_use_id === "string" ? body.tool_use_id : undefined,
  };
}

const LET_RUN = () => Response.json({});

/** What Claude Code reads as "do not run this call", with the reason shown to the model. */
function refusal(reason: string): Response {
  return Response.json({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

export type Control = (action: string, body: Record<string, unknown>) => Promise<unknown>;

export type WatchServer = { address: WatchAddress; stop: () => void; slowest: () => number };

/**
 * Something to put beside a tool's result, from outside the watch: a line of
 * context for the model, or null. It is asked after the watch has seen the
 * result, cannot hold or refuse the call, and a failure in it is a result
 * with nothing beside it (`src/persona/settled-beside.ts` is the one user).
 */
export type Annotate = (session: string, call: ToolCall, response: unknown) => string | null;

export type HookAnswerer = {
  answer: (req: Request) => Promise<Response>;
  /** The longest a call has been held before it ran, in ms. */
  slowest: () => number;
};

/**
 * What the listener answers, apart from the listening: a request in, a
 * response out. Apart so that a test can put a request through it without
 * opening a port.
 */
export function hookAnswerer(
  watch: Pick<Watch, "before" | "after">,
  control: Control,
  keyOf: () => string,
  annotate?: Annotate,
): HookAnswerer {
  let slowestMs = 0;
  async function answer(req: Request): Promise<Response> {
    if (req.headers.get("authorization") !== `Bearer ${keyOf()}`) {
      return new Response("unauthorized", { status: 401 });
    }
    const url = new URL(req.url);
    const [, route, rest] = /^\/([a-z]+)(?:\/(.*))?$/.exec(url.pathname) ?? [];
    try {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (route === "control") {
        return Response.json(await control(String(body.action ?? ""), body));
      }
      const session = rest ? decodeURIComponent(rest) : "";
      const call = callOf(body);
      if (!session || !call) return LET_RUN();
      if (route === "pre") {
        const started = performance.now();
        const decision = await watch.before(session, call);
        slowestMs = Math.max(slowestMs, performance.now() - started);
        return decision.allow ? LET_RUN() : refusal(decision.reason);
      }
      if (route === "post") {
        // Each on its own: what the watch makes of a result must not cost
        // the model its note, nor the note the watch its look at the result.
        const note = annotate ? beside(annotate, session, call, body.tool_response) : null;
        try {
          await watch.after(session, call, body.tool_response);
        } catch (err) {
          if (!note) throw err;
          log.warn("watch", "a hook call failed inside the watch, and was let run", {
            route,
            err: (err as Error).message.slice(0, 200),
          });
        }
        if (note) return withContext(note);
      }
      return LET_RUN();
    } catch (err) {
      log.warn("watch", "a hook call failed inside the watch, and was let run", {
        route,
        err: (err as Error).message.slice(0, 200),
      });
      return route === "control"
        ? Response.json({ ok: false, error: (err as Error).message })
        : LET_RUN();
    }
  }
  return { answer, slowest: () => slowestMs };
}

export function serveWatch(
  watch: Watch,
  dataDir: string,
  control: Control,
  annotate?: Annotate,
): WatchServer {
  let key = "";
  const hooks = hookAnswerer(watch, control, () => key, annotate);
  const listen = (port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      // A held call waits for the judge; the default would cut it off first.
      idleTimeout: 60,
      fetch: hooks.answer,
    });
  // Where the last watch answered, so a sub-agent that outlived the restart
  // is still calling a watch (security/watch/address.ts).
  const server = listenWhereLast(lastWatchAddress(dataDir), listen);
  const address = announceWatch(dataDir, server.port ?? 0);
  key = address.key;
  return {
    address,
    slowest: hooks.slowest,
    stop: () => {
      withdrawWatch(dataDir);
      server.stop(true);
    },
  };
}

function beside(
  annotate: Annotate,
  session: string,
  call: ToolCall,
  response: unknown,
): string | null {
  try {
    return annotate(session, call, response);
  } catch (err) {
    log.warn("watch", "a note for a tool result failed, and the result went without it", {
      err: (err as Error).message.slice(0, 200),
    });
    return null;
  }
}

/** Let the call's result stand, with a line of context next to it. */
function withContext(additionalContext: string): Response {
  return Response.json({
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext },
  });
}

/** Ask a running watch to do something, from another process. Null when none is running. */
export async function askWatch(
  address: WatchAddress | null,
  action: string,
  body: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<unknown | null> {
  if (!address) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/control`, {
      method: "POST",
      headers: { authorization: `Bearer ${address.key}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, action }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
