/** The website's server over a made-up machine, with a stand-in for the daemon. */
import { chatApp } from "../../dashboard/server/chat/app.ts";
import type { ServerEvent } from "../../dashboard/server/chat/types.ts";
import type { SubmitRequest } from "../../src/webchat/door.ts";
import type { LiveEvent } from "../../src/webchat/wire.ts";
import { ChatWorld } from "./chat-world.ts";

export const ORIGIN = "https://chat.example.com";

export class FakeDaemon {
  submitted: SubmitRequest[] = [];
  announced: Array<{ sessionKey: string; label: string }> = [];
  up = true;
  private followers = new Set<(e: LiveEvent) => void>();
  private streams = new Set<() => void>();

  door = {
    submit: async (req: SubmitRequest) => {
      this.submitted.push(req);
      return { ok: true as const, id: `web-${this.submitted.length}` };
    },
    stop: async (_session: string, _task: string | null) => true,
    signedIn: async (sessionKey: string, label: string) => {
      this.announced.push({ sessionKey, label });
    },
    live: async (_session: string, signal: AbortSignal) => (this.up ? this.stream(signal) : null),
  };

  private stream(signal: AbortSignal): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let leave = () => {};
    return new ReadableStream({
      start: (out) => {
        const tell = (e: LiveEvent) => out.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
        const end = () => out.close();
        this.followers.add(tell);
        this.streams.add(end);
        leave = () => {
          this.followers.delete(tell);
          this.streams.delete(end);
        };
        signal.addEventListener("abort", () => leave(), { once: true });
      },
      cancel: () => leave(),
    });
  }

  /** Go away, as a daemon that is restarting does. */
  leave(): void {
    this.up = false;
    for (const end of [...this.streams]) end();
    this.streams.clear();
    this.followers.clear();
  }

  emit(event: LiveEvent): void {
    for (const tell of this.followers) tell(event);
  }
}

export class ChatSite {
  readonly daemon = new FakeDaemon();
  readonly world: ChatWorld;
  readonly app: ReturnType<typeof chatApp>;

  constructor(opts: { now?: () => number } = {}) {
    this.world = new ChatWorld(this.daemon.door, { origin: ORIGIN, ...opts });
    this.app = chatApp(this.world.deps);
  }

  /** A request as a browser on the site would make it, unless `headers` says otherwise. */
  async ask(
    path: string,
    init: { cookie?: string; method?: string; json?: unknown; body?: string | Uint8Array } & {
      headers?: Record<string, string | null>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const method = init.method ?? (init.json !== undefined || init.body ? "POST" : "GET");
    const given: Record<string, string | null> = {
      host: new URL(ORIGIN).host,
      "sec-fetch-site": "same-origin",
      ...(method === "GET" ? {} : { origin: ORIGIN }),
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...init.headers,
    };
    const headers = Object.entries(given).filter((h): h is [string, string] => h[1] !== null);
    return await this.app.request(path, {
      method,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : (init.body as string),
      signal: init.signal,
    });
  }

  async json<T>(path: string, cookie: string): Promise<T> {
    const res = await this.ask(path, { cookie });
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** Open the live stream; `next` waits for the first event the test accepts. */
  async live(path: string, cookie: string) {
    const ending = new AbortController();
    const res = await this.ask(path, { cookie, signal: ending.signal });
    const seen: ServerEvent[] = [];
    let ended = false;
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      try {
        for await (const chunk of res.body!) {
          const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
          rest = parts.pop() ?? "";
          for (const p of parts) {
            if (p.startsWith("data: ")) seen.push(JSON.parse(p.slice(6)) as ServerEvent);
          }
        }
      } catch {}
      ended = true;
    })();
    const until = async (done: () => boolean, what: string) => {
      const by = Date.now() + 8_000;
      while (!done()) {
        if (Date.now() > by)
          throw new Error(`never happened: ${what}. Seen: ${JSON.stringify(seen).slice(0, 600)}`);
        await Bun.sleep(10);
      }
    };
    return {
      seen,
      next: async <K extends ServerEvent["type"]>(
        type: K,
        accept: (e: Extract<ServerEvent, { type: K }>) => boolean = () => true,
      ) => {
        const match = (e: ServerEvent) =>
          e.type === type && accept(e as Extract<ServerEvent, { type: K }>);
        await until(() => seen.some(match), type);
        return seen.find(match) as Extract<ServerEvent, { type: K }>;
      },
      ended: () => until(() => ended, "the end"),
      close: () => ending.abort(),
    };
  }

  close(): void {
    this.world.close();
  }
}
