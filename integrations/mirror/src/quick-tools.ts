/**
 * The quick voice's tools, served to its model process by the daemon
 * itself: a loopback listener with a key of its own, so a call is a function
 * call here and answers from what is already stored.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

/** `say` is set when the person has to be told something the model did not know. */
export type ToolReply = { ok: boolean; text: string };

export type ReplyChoice = {
  kind: "status" | "correction" | "detail" | "dismiss";
  text?: string;
  mistake?: boolean;
  id?: string;
};

export type QuickToolHandlers = {
  respond(input: ReplyChoice): ToolReply;
  show_screen(input: { name: string }): ToolReply;
  take_down(input: { what: string }): ToolReply;
  timer(input: {
    minutes?: number;
    name?: string;
    id?: string;
    by?: "choice" | "all";
    action?: "start" | "clear" | "show" | "restore";
  }): ToolReply;
  look_up(input: { id: string }): ToolReply;
  hand_to_edmund(input: { task: string; topic?: string; detail?: boolean }): ToolReply;
};

export type QuickToolName = keyof QuickToolHandlers;

const TOOLS: Record<QuickToolName, { description: string; input: z.ZodRawShape }> = {
  respond: {
    description:
      "Read only, ends the turn. correction answers a challenged fact from displayed notes. status checks the last action or a timer by id without changing anything. detail only for an explicit request for more. dismiss closes quietly.",
    input: {
      kind: z.enum(["status", "correction", "detail", "dismiss"]),
      text: z
        .string()
        .max(4000)
        .optional()
        .describe("Only for correction (one short current fact) or detail (the complete answer)."),
      id: z.string().optional().describe("For a timer status, copy the id from the current list."),
      mistake: z
        .boolean()
        .optional()
        .describe("True for our mistake. The tool adds the apology, omit it from text."),
    },
  },
  show_screen: {
    description: "Put one of the ready screens on the glass, by name.",
    input: { name: z.string().min(1).max(60) },
  },
  take_down: {
    description: "Remove a screen or card by name. For timers use timer instead.",
    input: { what: z.string().min(1) },
  },
  timer: {
    description:
      "Start a new timer with minutes and optional name. Show makes a running timer large and confirms time left. Restore a removed timer at its original deadline. Clear only a specific timer the user identified. One id per call. On a tie first call clear with a tied id and omit by to request a choice.",
    input: {
      action: z.enum(["start", "clear", "show", "restore"]),
      id: z
        .string()
        .optional()
        .describe("Required for clear, show and restore. Copy from the latest timer list."),
      by: z
        .enum(["choice", "all"])
        .optional()
        .describe(
          "Only for a tie. Use choice after they answer the tool’s question, or all when they explicitly want every timer cleared.",
        ),
      minutes: z.coerce.number().optional(),
      name: z.string().optional().describe("Only for start, if they named it."),
    },
  },
  look_up: {
    description:
      "Only for card details beyond the notes. If the answer is in the notes, answer directly without this tool. Otherwise use the short card id, list for titles, missing for an absent card.",
    input: { id: z.string().min(1).max(60) },
  },
  hand_to_edmund: {
    description:
      "Give a task to the full Edmund, who works on it behind you. Returns at once, with no answer yet.",
    input: {
      task: z.string().min(1).max(1500),
      detail: z.boolean().optional().describe("They explicitly asked for a detailed answer."),
      topic: z
        .string()
        .optional()
        .describe('Two or three words naming it, to say aloud later: "flight", "pharmacy hours".'),
    },
  },
};

export type QuickToolServer = {
  /** An MCP server over HTTP on this machine, for any client that sends these. */
  url: string;
  headers: { Authorization: string };
  /** A file for the model process's --mcp-config. Holds the key, so owner-only. */
  configPath: string;
  /** For --allowedTools. */
  allowed: string[];
  close(): void;
};

export function serveQuickTools(handlers: QuickToolHandlers): QuickToolServer {
  const key = randomBytes(24).toString("hex");
  const build = () => {
    const server = new McpServer({ name: "quick", version: "1.0.0" });
    for (const [name, tool] of Object.entries(TOOLS)) {
      server.registerTool(
        name,
        { description: tool.description, inputSchema: tool.input },
        async (input: unknown) => {
          const run = handlers[name as QuickToolName] as (input: unknown) => ToolReply;
          let reply: ToolReply;
          try {
            reply = run(input);
          } catch (err) {
            console.warn(`[mirror] quick tool ${name}: ${(err as Error).message.slice(0, 160)}`);
            reply = { ok: false, text: "That did not work. Say so in one short sentence." };
          }
          return { content: [{ type: "text" as const, text: reply.text }], isError: !reply.ok };
        },
      );
    }
    return server;
  };

  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${key}`) {
        return new Response("no", { status: 401 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const server = build();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      try {
        // The transport insists on both media types; some clients name one.
        const forgiving = new Headers(req.headers);
        forgiving.set("accept", "application/json, text/event-stream");
        return await transport.handleRequest(
          new Request(req.url, { method: "POST", headers: forgiving, body: await req.text() }),
        );
      } finally {
        void server.close().catch(() => {});
      }
    },
  });

  const url = `http://127.0.0.1:${listener.port}/mcp`;
  const headers = { Authorization: `Bearer ${key}` };
  const dir = mkdtempSync(join(tmpdir(), "edmund-quick-"));
  const configPath = join(dir, "tools.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: { quick: { type: "http", url, headers } },
    }),
    { mode: 0o600 },
  );

  return {
    url,
    headers,
    configPath,
    allowed: Object.keys(TOOLS).map((name) => `mcp__quick__${name}`),
    close() {
      void listener.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
