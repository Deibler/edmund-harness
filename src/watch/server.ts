/**
 * The watch's listener: where every worker's tool calls arrive.
 *
 * It answers on loopback only, and only a caller holding the watch's key
 * (address.ts). Two things come in from workers: a call about to run
 * (`/pre/<chat>`), answered with nothing to let it run or a refusal to stop
 * it, and a call that has run (`/post/<chat>`). A third path lets the
 * command line ask the running watch to do something (`/control`).
 *
 * The answer to a call that has run can carry a line of context to the
 * model. Two things ride on that: what the conversation has settled about
 * something the result names (`Annotate`), and, for a Codex turn, a message
 * that arrived while it works (src/codex/mid-turn.ts).
 *
 * An error anywhere in here answers "let it run". A worker waits on this for
 * every tool call it makes: the one thing this must never do is fail closed.
 */
import { takeForCodexTurn } from "../codex/mid-turn.ts";
import {
  HOOK_TIMEOUT_SECONDS,
  type WatchAddress,
  announceWatch,
  lastWatchAddress,
  listenWhereLast,
  withdrawWatch,
} from "../security/watch/address.ts";
import { log } from "../util/log.ts";
import { callsFromCodex } from "./codex-call.ts";
import type { ToolCall, Watch } from "./service.ts";

type HookBody = {
  tool_name?: unknown;
  tool_input?: unknown;
  tool_use_id?: unknown;
  tool_response?: unknown;
  cwd?: unknown;
};

/**
 * The calls one hook body stands for. A Claude worker's is one call. A Codex
 * worker says so in its address (`?cli=codex`, codexWatchHookArgs) and its
 * call is put in the rules' words first (codex-call.ts): a patch that
 * touches three files is three calls.
 */
function callsOf(body: HookBody, cli: string | null): ToolCall[] {
  const call = callOf(body);
  if (!call) return [];
  if (cli !== "codex") return [call];
  return callsFromCodex({
    tool_name: call.tool,
    tool_input: call.input,
    tool_use_id: call.id,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
  });
}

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

/** What waits in the channel for a helper on Codex, and counts as read once
 *  it is returned (`takePosts`, src/agents/feed.ts). */
export type HelperPosts = (session: string) => string | null;

export type HookExtras = {
  annotate?: Annotate;
  helperPosts?: HelperPosts;
  now?: () => number;
};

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
  { annotate, helperPosts, now = () => performance.now() }: HookExtras = {},
): HookAnswerer {
  let slowestMs = 0;
  async function answer(req: Request): Promise<Response> {
    if (req.headers.get("authorization") !== `Bearer ${keyOf()}`) {
      return new Response("unauthorized", { status: 401 });
    }
    const arrived = now();
    const url = new URL(req.url);
    const [, route, rest] = /^\/([a-z]+)(?:\/(.*))?$/.exec(url.pathname) ?? [];
    try {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (route === "control") {
        return Response.json(await control(String(body.action ?? ""), body));
      }
      const session = rest ? decodeURIComponent(rest) : "";
      const calls = callsOf(body, url.searchParams.get("cli"));
      const call = calls[0];
      if (!session || !call) return LET_RUN();
      if (route === "pre") {
        const started = performance.now();
        // The first refusal stops the whole call.
        for (const each of calls) {
          const decision = await watch.before(session, each);
          if (!decision.allow) {
            slowestMs = Math.max(slowestMs, performance.now() - started);
            return refusal(decision.reason);
          }
        }
        slowestMs = Math.max(slowestMs, performance.now() - started);
        return LET_RUN();
      }
      if (route === "post") {
        // Each on its own: what the watch makes of a result must not cost
        // the model its note, nor the note the watch its look at the result.
        const note = annotate ? beside(annotate, session, call, body.tool_response) : null;
        let failed: Error | null = null;
        try {
          for (const each of calls) await watch.after(session, each, body.tool_response);
        } catch (err) {
          failed = err as Error;
        }
        // What arrived for a Codex turn, or a helper on Codex, while it
        // works, handed over at this tool step. Taken last and only with
        // time to spare: it counts as seen from here, and an answer that
        // came after the hook gave up would lose it.
        const inTime = now() - arrived < HOOK_TIMEOUT_SECONDS.after * 500;
        const waiting = !inTime
          ? null
          : session.startsWith("agent:")
            ? url.searchParams.get("cli") === "codex" && helperPosts
              ? helperPosts(session)
              : null
            : takeForCodexTurn(session, url.searchParams.get("turn"));
        const context = [note, waiting].filter((part) => part).join("\n\n");
        if (failed) {
          if (!context) throw failed;
          log.warn("watch", "a hook call failed inside the watch, and was let run", {
            route,
            err: failed.message.slice(0, 200),
          });
        }
        if (context) return withContext(context);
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
  extras: Omit<HookExtras, "now"> = {},
): WatchServer {
  let key = "";
  const hooks = hookAnswerer(watch, control, () => key, extras);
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
