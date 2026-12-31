/**
 * The quick voice's model: one small Claude process kept waiting, with a short
 * prompt, its six tools (quick-tools.ts) and no thinking, so the first words
 * come as soon as it can write them. It runs on the same login as the rest of
 * the assistant.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { SHORT_CACHE_ENV, directClaudeEnv } from "../../../src/model/direct-env.ts";

/** A model can finish a text-only step before its session settles. */
export type QuickText = (delta: string, complete?: boolean) => void;

export interface QuickModel {
  /**
   * The reply to one message, reported as it is written. `onTool` says a tool
   * call is starting: what was written before it is complete. One at a time.
   */
  ask(message: string, onText: QuickText, onTool?: () => void): Promise<string>;
  /** Drop the reply being written. The next ask starts clean. */
  stop(): void;
  /** Forget the conversation and get a fresh process ready. */
  reset(): void;
  close(): void;
}

type Waiting = {
  onText: QuickText;
  onTool: () => void;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  text: string;
  timer: ReturnType<typeof setTimeout>;
};

/** How the Claude process reaches the tools; another model uses their url and key. */
export type QuickToolAccess = { configPath: string; allowed: string[] };

function quickArgs(model: string, prompt: string, tools?: QuickToolAccess): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify({ autoMemoryEnabled: false, alwaysThinkingEnabled: false }),
    "--strict-mcp-config",
    ...(tools ? ["--mcp-config", tools.configPath, "--allowedTools", tools.allowed.join(",")] : []),
    "--tools",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--model",
    model,
    "--effort",
    "low",
    "--system-prompt",
    prompt,
  ];
}

export class ClaudeQuickModel implements QuickModel {
  private child: ChildProcess | null = null;
  private waiting: Waiting | null = null;
  private buffer = "";

  constructor(
    private readonly model: string,
    private readonly prompt: string,
    private readonly tools?: QuickToolAccess,
    private readonly patienceMs = 20_000,
  ) {
    this.start();
  }

  private start(): ChildProcess {
    const child = spawn("claude", quickArgs(this.model, this.prompt, this.tools), {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...directClaudeEnv(), ...SHORT_CACHE_ENV, MAX_THINKING_TOKENS: "0" },
      // Nowhere with a project's instructions to read.
      cwd: tmpdir(),
    });
    this.child = child;
    this.buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child === child) this.read(chunk.toString("utf8"));
    });
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      this.fail(new Error("the quick model stopped"));
    };
    child.on("error", gone);
    child.on("close", gone);
    child.stdin?.on("error", gone);
    return child;
  }

  ask(message: string, onText: QuickText, onTool = () => {}): Promise<string> {
    if (this.waiting) return Promise.reject(new Error("the quick model is busy"));
    const child = this.child ?? this.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error("the quick model was too slow"));
        this.reset();
      }, this.patienceMs);
      this.waiting = { onText, onTool, resolve, reject, text: "", timer };
      child.stdin?.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: message } })}\n`,
      );
    });
  }

  stop(): void {
    if (!this.waiting) return;
    this.fail(new Error("stopped"));
    this.reset();
  }

  reset(): void {
    this.close();
    this.start();
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.fail(new Error("closed"));
    child?.kill("SIGTERM");
  }

  private fail(error: Error): void {
    const waiting = this.waiting;
    if (!waiting) return;
    this.waiting = null;
    clearTimeout(waiting.timer);
    waiting.reject(error);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let end = this.buffer.indexOf("\n");
    while (end >= 0) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      this.event(line);
      end = this.buffer.indexOf("\n");
    }
  }

  private event(line: string): void {
    const waiting = this.waiting;
    if (!waiting || !line.startsWith("{")) return;
    let event: {
      type?: string;
      is_error?: boolean;
      result?: string;
      event?: {
        type?: string;
        delta?: { type?: string; text?: string; stop_reason?: string };
        content_block?: { type?: string };
      };
    };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "stream_event" && event.event?.content_block?.type === "tool_use") {
      waiting.onTool();
      return;
    }
    const delta = event.type === "stream_event" ? event.event?.delta : undefined;
    if (delta?.type === "text_delta" && delta.text) {
      waiting.text += delta.text;
      waiting.onText(delta.text);
      return;
    }
    if (event.event?.type === "message_delta" && delta?.stop_reason === "end_turn") {
      waiting.onText("", true);
      return;
    }
    if (event.type !== "result") return;
    if (event.is_error) {
      this.fail(new Error(event.result?.slice(0, 160) || "the quick model failed"));
      return;
    }
    this.waiting = null;
    clearTimeout(waiting.timer);
    waiting.resolve(waiting.text || (event.result ?? ""));
  }
}
