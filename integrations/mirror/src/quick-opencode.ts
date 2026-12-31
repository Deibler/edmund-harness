/**
 * The quick voice on an OpenRouter model, run through opencode.
 *
 * The daemon starts its own opencode server: loopback only, a new password each
 * start, a home and working folder of its own that are deleted on close. Every
 * tool opencode ships with is denied; the model is offered only the mirror's
 * typed tools. The OpenRouter key goes into that one process's environment and
 * nowhere else.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { QuickModel, QuickText, QuickToolAccess } from "./quick-model.ts";

const AGENT = "quick";
/** opencode names an MCP tool "<server>_<tool>". */
const SERVER = "mirror";
/** A spoken reply and a tool call fit in this many times over. */
const MAX_OUTPUT_TOKENS = 500;
/** Nothing should ever take this long; the reply is cut off where it is. */
const LONGEST_MS = 20_000;
/** Tools whose result the model still has to put into words. */
const ANSWERS = new Set([`${SERVER}_look_up`]);

export type OpencodeSettings = {
  /** OpenRouter key. */
  key: string;
  prompt: string;
  tools: QuickToolAccess;
  /** OpenRouter model name. */
  model: string;
  /** The opencode program. Blank finds the usual install. */
  binary?: string;
  /** Stand-in for OpenRouter, for tests. */
  baseUrl?: string;
  /** Dollars per million tokens, in or out. A host that costs more is not used. */
  maxPrice?: number;
};

/** What one step of a reply cost, as opencode reports it. */
export type QuickUsage = { cost: number; input: number; output: number; reasoning: number };

const DIR_PREFIX = "edmund-quick-oc-";

/** Delete what a daemon that died left behind: the folders hold its chats. */
function sweep(): void {
  for (const name of readdirSync(tmpdir())) {
    const owner =
      name.startsWith(DIR_PREFIX) && Number(name.slice(DIR_PREFIX.length).split("-")[0]);
    if (!owner) continue;
    try {
      process.kill(owner, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      }
    }
  }
}

export function findOpencode(binary = ""): string | null {
  const places = [
    binary,
    join(homedir(), ".opencode/bin/opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
  ];
  return places.find((p) => p && existsSync(p)) ?? null;
}

/** The only hosts allowed: zero retention, no training on it, under the price, fastest first. */
function routing(maxPrice: number) {
  return {
    sort: "latency",
    zdr: true,
    data_collection: "deny",
    max_price: { prompt: maxPrice, completion: maxPrice },
  };
}

/** opencode's settings. Holds the tool server's password, never the OpenRouter key. */
function opencodeConfig(
  settings: OpencodeSettings,
  mcp: { url: string; headers: Record<string, string> },
  toolNames: string[],
) {
  return {
    share: "disabled",
    update: "disable",
    snapshots: false,
    warming: false,
    websearch: false,
    automations: false,
    lsp: false,
    formatter: false,
    compaction: { auto: false },
    model: `openrouter/${settings.model}`,
    providers: {
      openrouter: {
        ...(settings.baseUrl ? { settings: { baseURL: settings.baseUrl } } : {}),
        models: {
          [settings.model]: {
            limit: { context: 128_000, output: MAX_OUTPUT_TOKENS },
            body: {
              provider: routing(settings.maxPrice ?? 1),
              reasoning: { enabled: false },
            },
          },
        },
      },
    },
    mcp: {
      // codemode would hide the tools behind one that runs code.
      servers: { [SERVER]: { type: "remote", ...mcp, oauth: false, codemode: false } },
    },
    // Last rule wins: everything off, then these on.
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...toolNames.map((name) => ({
        action: `${SERVER}_${name}`,
        resource: "*",
        effect: "allow",
      })),
    ],
    agents: { [AGENT]: { mode: "primary", system: settings.prompt, steps: 3 } },
  };
}

type Turn = {
  onText: QuickText;
  onTool: () => void;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  text: string;
  /** A new step's words so far, while they may be the last step's over again. */
  held: string | null;
  /** A tool call has started, so what it does may already be done. */
  acted: boolean;
  /** Tools of the step now running, by call id. */
  calls: Map<string, string>;
  /** A tool of this step failed or has an answer the model must say. */
  unfinished: boolean;
  timer: ReturnType<typeof setTimeout>;
};

type Running = {
  child: ChildProcess;
  dir: string;
  url: string;
  auth: string;
  events: AbortController;
  log: string;
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export class OpencodeQuickModel implements QuickModel {
  /** Every step's cost since the start. */
  readonly usage: QuickUsage[] = [];
  private server: Promise<Running> | null = null;
  private running: Running | null = null;
  private session: Promise<string> | null = null;
  private sessionId = "";
  private turn: Turn | null = null;
  private stopping: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Counts asks and stops, so an ask stopped while still starting never sends. */
  private generation = 0;

  constructor(private readonly settings: OpencodeSettings) {
    this.prepare();
  }

  async ask(message: string, onText: QuickText, onTool = () => {}): Promise<string> {
    if (this.turn) throw new Error("the quick model is busy");
    if (this.closed) throw new Error("closed");
    const generation = ++this.generation;
    return new Promise<string>((resolve, reject) => {
      const turn: Turn = {
        onText,
        onTool,
        resolve,
        reject,
        text: "",
        held: null,
        acted: false,
        calls: new Map(),
        unfinished: false,
        timer: setTimeout(() => this.cut(new Error("the quick model was too slow")), LONGEST_MS),
      };
      this.turn = turn;
      void (async () => {
        try {
          await this.stopping;
          const id = await this.ready();
          if (generation !== this.generation || this.turn !== turn) return;
          await this.call("POST", `/api/session/${id}/prompt`, { text: message });
        } catch (error) {
          if (this.turn !== turn) return;
          this.forgetSession();
          this.fail(error as Error);
        }
      })();
    });
  }

  stop(): void {
    if (!this.turn) return;
    this.generation += 1;
    this.interrupt();
    // The next ask starts clean.
    this.forgetSession();
    this.fail(new Error("stopped"));
    this.prepare();
  }

  /** Resolves once a stopped reply can no longer call a tool. */
  async idle(): Promise<void> {
    await this.stopping;
  }

  reset(): void {
    if (this.closed) return;
    this.stop();
    this.forgetSession();
    this.prepare();
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.fail(new Error("closed"));
    this.shut();
  }

  /** Get a server and a session waiting, ahead of need. */
  private prepare(): void {
    void this.ready().catch((error) => {
      if (!this.closed) console.warn(`[mirror] quick opencode: ${(error as Error).message}`);
    });
  }

  private async ready(): Promise<string> {
    const running = await this.start();
    if (!this.session) {
      const session = this.call("POST", "/api/session", {
        // A title of our own, or opencode asks a model to write one.
        title: AGENT,
        agent: AGENT,
        model: { providerID: "openrouter", id: this.settings.model },
        location: { directory: join(running.dir, "empty") },
      }).then((made) => {
        const id = (made as { data: { id: string } }).data.id;
        if (this.session === session) this.sessionId = id;
        return id;
      });
      this.session = session;
      session.catch(() => {
        if (this.session === session) this.session = null;
      });
    }
    return this.session;
  }

  private start(): Promise<Running> {
    if (this.closed) return Promise.reject(new Error("closed"));
    if (!this.server) {
      const server = this.launch();
      this.server = server;
      server.catch(() => {
        if (this.server === server) this.shut();
      });
    }
    return this.server;
  }

  private async launch(): Promise<Running> {
    const binary = findOpencode(this.settings.binary);
    if (!binary) throw new Error("opencode is not installed");
    if (!this.settings.key) throw new Error("no OpenRouter key");
    const mcp = JSON.parse(readFileSync(this.settings.tools.configPath, "utf8")) as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
    };
    const { url: toolsUrl, headers } = Object.values(mcp.mcpServers)[0]!;
    const toolNames = this.settings.tools.allowed.map((name) => name.split("__").pop()!);
    const port = await freePort();
    if (this.closed) throw new Error("closed");
    sweep();
    const dir = mkdtempSync(join(tmpdir(), `${DIR_PREFIX}${process.pid}-`));
    for (const name of ["empty", "config", "data", "state", "cache"]) mkdirSync(join(dir, name));
    const password = randomBytes(24).toString("hex");
    // --stdio ends the server when its input closes, so it cannot outlive the
    // daemon, however the daemon goes.
    const args = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", String(port)];
    const child = spawn(binary, args, {
      cwd: join(dir, "empty"),
      // Built from nothing: no other secret of the daemon's goes along, and no
      // one's opencode or Claude settings are read.
      env: {
        HOME: dir,
        PATH: "/usr/bin:/bin",
        TMPDIR: tmpdir(),
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_DATA_HOME: join(dir, "data"),
        XDG_STATE_HOME: join(dir, "state"),
        XDG_CACHE_HOME: join(dir, "cache"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(
          opencodeConfig(this.settings, { url: toolsUrl, headers }, toolNames),
        ),
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_PASSWORD: password,
        OPENROUTER_API_KEY: this.settings.key,
      },
      // Its output is dropped: it can quote requests.
      stdio: ["pipe", "ignore", "ignore"],
    });
    const running: Running = {
      child,
      dir,
      url: `http://127.0.0.1:${port}`,
      auth: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      events: new AbortController(),
      log: "",
    };
    this.running = running;
    const gone = () => {
      if (this.running !== running) return;
      this.shut();
      this.fail(new Error("opencode stopped"));
    };
    child.on("error", gone);
    child.on("exit", gone);
    child.stdin?.on("error", gone);
    await this.listen(running);
    return running;
  }

  /** Wait for the server, then read its events until it goes. */
  private async listen(running: Running): Promise<void> {
    const until = Date.now() + 10_000;
    let response: Response | null = null;
    while (!response) {
      if (this.running !== running) throw new Error("opencode did not start");
      try {
        const got = await fetch(`${running.url}/api/event`, {
          headers: { authorization: running.auth },
          signal: running.events.signal,
        });
        if (got.ok) response = got;
      } catch {
        // Not listening yet.
      }
      if (!response) {
        if (Date.now() > until) throw new Error("opencode did not start");
        await Bun.sleep(50);
      }
    }
    void this.read(running, response);
  }

  private async read(running: Running, response: Response): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk, { stream: true });
        let end = buffer.indexOf("\n\n");
        while (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf("\n\n");
          if (!block.startsWith("data:")) continue;
          try {
            this.event(JSON.parse(block.slice(5)));
          } catch (error) {
            console.warn(
              `[mirror] quick opencode event: ${(error as Error).message.slice(0, 120)}`,
            );
          }
        }
      }
    } catch {
      // Closed, or the server went.
    }
    if (this.running !== running || this.closed) return;
    this.shut();
    this.fail(new Error("opencode stopped"));
  }

  private event(event: { type: string; data?: Record<string, any> }): void {
    const data = event.data;
    const turn = this.turn;
    if (!data || data.sessionID !== this.sessionId) return;
    if (event.type === "session.step.ended" || event.type === "session.step.failed") {
      if (data.tokens) {
        // Only the latest are kept: the daemon runs for weeks.
        if (this.usage.length >= 1_000) this.usage.shift();
        this.usage.push({
          cost: data.cost ?? 0,
          input: (data.tokens.input ?? 0) + (data.tokens.cache?.read ?? 0),
          output: data.tokens.output ?? 0,
          reasoning: data.tokens.reasoning ?? 0,
        });
      }
    }
    if (!turn) return;
    switch (event.type) {
      case "session.text.delta": {
        if (!data.delta) return;
        let fresh: string = data.delta;
        if (turn.held !== null) {
          // After a look-up it sometimes starts over with what it had said.
          turn.held += data.delta;
          const next = turn.held.trimStart();
          const said = turn.text.trim();
          if (said.startsWith(next)) return;
          fresh = next.startsWith(said) ? next.slice(said.length) : turn.held;
          turn.held = null;
        }
        turn.text += fresh;
        turn.onText(fresh);
        return;
      }
      case "session.tool.input.started": {
        turn.acted = true;
        turn.calls.set(data.id, data.name);
        if (ANSWERS.has(data.name)) turn.unfinished = true;
        turn.onTool();
        return;
      }
      case "session.tool.failed": {
        turn.unfinished = true;
        return;
      }
      case "session.step.ended": {
        // A plain reply can play before session.execution.succeeded arrives.
        if (!turn.acted && turn.text.trim()) turn.onText("", true);
        // The sentence is said and the tools are done: a second step would only
        // cost time and money, or say it twice.
        const done = turn.calls.size > 0 && !turn.unfinished && turn.text.trim() !== "";
        turn.calls.clear();
        turn.unfinished = false;
        turn.held = turn.text.trim() ? "" : null;
        if (done) {
          this.interrupt();
          this.succeed();
        }
        return;
      }
      // opencode asks again when a step came back empty.
      case "session.synthetic": {
        this.cut(new Error("the quick model said nothing"));
        return;
      }
      case "session.execution.succeeded": {
        if (turn.text.trim() || turn.acted) this.succeed();
        else this.fail(new Error("the quick model said nothing"));
        return;
      }
      case "session.execution.failed": {
        const why = String(data.error?.message ?? data.error?.type ?? "failed").slice(0, 160);
        this.cut(new Error(why));
        return;
      }
    }
  }

  /**
   * End a reply that went wrong. If anything was said or done it stands, so no
   * one else answers it a second time.
   */
  private cut(error: Error): void {
    const turn = this.turn;
    if (!turn) return;
    this.interrupt();
    if (turn.text.trim() || turn.acted) {
      console.warn(`[mirror] quick opencode: ${error.message}`);
      this.succeed();
    } else {
      this.forgetSession();
      this.fail(error);
    }
  }

  private succeed(): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.timer);
    turn.resolve(turn.text);
  }

  private fail(error: Error): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.timer);
    turn.reject(error);
  }

  private interrupt(): void {
    if (!this.sessionId || !this.running) return;
    this.stopping = this.call("POST", `/api/session/${this.sessionId}/interrupt`).catch(() => {});
  }

  private forgetSession(): void {
    this.session = null;
    this.sessionId = "";
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const running = this.running;
    if (!running) throw new Error("opencode is not running");
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: running.auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`opencode answered ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  private shut(): void {
    const running = this.running;
    this.running = null;
    this.server = null;
    this.forgetSession();
    if (!running) return;
    running.events.abort();
    running.child.kill("SIGTERM");
    const dir = running.dir;
    const hard = setTimeout(() => running.child.kill("SIGKILL"), 2_000);
    hard.unref?.();
    running.child.once("exit", () => {
      clearTimeout(hard);
      rmSync(dir, { recursive: true, force: true });
    });
    // If the daemon is going down there may be no exit event to wait for.
    rmSync(dir, { recursive: true, force: true });
  }
}
