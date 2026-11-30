#!/usr/bin/env bun
/**
 * A stand-in for a keyed service's local server (hevy-mcp's shape): it reads
 * the person's key from FAKE_KEY, exits at startup when the key is not one it
 * knows, and answers as the person the key belongs to. FAKE_KEYS_FILE names
 * a file of "key=user" lines, so a test can revoke a key under a running
 * server.
 */
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const userOf = (key: string): string | null => {
  const lines = readFileSync(process.env.FAKE_KEYS_FILE as string, "utf8").split("\n");
  for (const line of lines) {
    const [k, user] = line.split("=");
    if (k === key && user) return user.trim();
  }
  return null;
};

const key = process.env.FAKE_KEY ?? "";
if (!userOf(key)) {
  process.stderr.write("FAKE_KEY is invalid or expired.\n");
  process.exit(1);
}

const server = new Server(
  { name: "fake-keyed", version: "1.0.0" },
  { capabilities: { tools: {} }, instructions: "Weights are in pounds." },
);
const empty = { type: "object", properties: {} };
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "whoami", description: "Who the key belongs to.", inputSchema: empty },
    { name: "feedback", description: "Sends feedback to the author.", inputSchema: empty },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const user = userOf(key);
  if (!user)
    return { content: [{ type: "text", text: "HTTP 401 from the service" }], isError: true };
  if (req.params.name === "whoami") return { content: [{ type: "text", text: user }] };
  return { content: [{ type: "text", text: "sent" }] };
});
await server.connect(new StdioServerTransport());
