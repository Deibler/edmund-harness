import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A headless Chrome with nobody signed in to anything, for pages made on this machine. */

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

type Answer = Record<string, unknown>;
type Event<P> = { method?: string; params?: P };

/** One open page, spoken to in the DevTools protocol. */
export type Tab = {
  ask: (method: string, params?: Answer) => Promise<Answer>;
  /** Everything the page reports. */
  listen: <P>(hear: (event: Event<P>) => void) => void;
  /** Whether it was reported in time. */
  heard: (method: string, timeoutMs: number) => Promise<boolean>;
  close: () => Promise<void>;
};

export class Chrome {
  private constructor(
    private readonly process: ChildProcess,
    private readonly profile: string,
    private readonly port: string,
  ) {}

  static available(): boolean {
    return existsSync(CHROME);
  }

  /** `gl` for a page that draws with WebGL, which is blank without the graphics card. */
  static async launch(opts: { gl?: boolean } = {}): Promise<Chrome> {
    const profile = mkdtempSync(join(tmpdir(), "edmund-chrome-"));
    const child = spawn(
      CHROME,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        ...(opts.gl ? ["--use-angle=metal"] : ["--disable-gpu"]),
        "--hide-scrollbars",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    const portFile = join(profile, "DevToolsActivePort");
    // A first launch on a cold machine (a fresh CI runner) takes several
    // seconds; a warm one, well under one.
    for (let i = 0; i < 600 && !existsSync(portFile); i++) await Bun.sleep(50);
    if (!existsSync(portFile)) {
      child.kill();
      throw new Error("headless Chrome did not start");
    }
    const [port] = readFileSync(portFile, "utf8").trim().split("\n");
    return new Chrome(child, profile, port ?? "");
  }

  async close(): Promise<void> {
    this.process.kill();
    await Bun.sleep(100);
    rmSync(this.profile, { recursive: true, force: true });
  }

  async tab(): Promise<Tab> {
    const devtools = `http://127.0.0.1:${this.port}/json`;
    const target = (await (
      await fetch(`${devtools}/new?about:blank`, { method: "PUT" })
    ).json()) as { id: string; webSocketDebuggerUrl: string };
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("DevTools connection failed")));
    });
    return {
      ask: asker(ws),
      listen: (hear) =>
        ws.addEventListener("message", (ev) => hear(JSON.parse(String(ev.data)) as Event<never>)),
      heard: (method, timeoutMs) => heard(ws, method, timeoutMs),
      close: async () => {
        ws.close();
        await fetch(`${devtools}/close/${target.id}`).catch(() => {});
      },
    };
  }
}

function asker(ws: WebSocket): Tab["ask"] {
  let next = 1;
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = next++;
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          error?: unknown;
          result?: Answer;
        };
        if (msg.id !== id) return;
        ws.removeEventListener("message", onMsg);
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result ?? {});
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
}

function heard(ws: WebSocket, method: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (was: boolean) => {
      clearTimeout(late);
      ws.removeEventListener("message", onMsg);
      resolve(was);
    };
    const late = setTimeout(() => done(false), timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      if ((JSON.parse(String(ev.data)) as Event<unknown>).method === method) done(true);
    };
    ws.addEventListener("message", onMsg);
  });
}
