/**
 * The few tools a conversation has without looking them up. A name that is no
 * tool any more marks nothing and says nothing, and a definition that grows is
 * in every request of every conversation, so both are held here.
 */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ConfigSchema } from "../src/config/config.ts";
import { assembleCoreTools } from "../src/mcp/server.ts";
import { UP_FRONT_BUDGET_CHARS, UP_FRONT_TOOLS, publishedTools } from "../src/mcp/up-front.ts";

const PERSON = "imessage:dm:+15550100001";

function coreTools(sessionKey: string, tier: "operator" | "contact" = "operator") {
  const config = ConfigSchema.parse({
    security: { operator_handles: ["+15550100001"] },
    self: { handles: [] },
    allowlist: { dm: ["+15550100001"], groups: [] },
    identity: {},
  });
  config.paths.data_dir = tmpdir();
  return assembleCoreTools({
    config,
    cron: null,
    chatDb: null,
    contacts: null,
    sessionKey,
    chatGuids: [],
    sandboxPath: tmpdir(),
    dataDir: tmpdir(),
    bgJobs: null,
    guestTier: null,
    sessionTier: tier,
  } as never);
}

/** The list as a client of the server gets it. */
async function listed(sessionKey: string, tier?: "operator" | "contact") {
  const tools = coreTools(sessionKey, tier);
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: publishedTools(tools, sessionKey),
  }));
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}
const marked = (tools: Awaited<ReturnType<typeof listed>>) =>
  tools.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true);

describe("tools a conversation has from the start", () => {
  test("each name is a tool, for a contact as for the operator, and the rest are looked up", async () => {
    for (const tier of ["operator", "contact"] as const) {
      const tools = await listed(PERSON, tier);
      expect(
        marked(tools)
          .map((t) => t.name)
          .sort(),
      ).toEqual([...UP_FRONT_TOOLS].sort());
      expect(tools.length).toBeGreaterThan(UP_FRONT_TOOLS.size * 4);
    }
  });

  test("their definitions keep to the budget", async () => {
    const chars = marked(await listed(PERSON)).reduce(
      (n, t) => n + JSON.stringify([t.name, t.description, t.inputSchema]).length,
      0,
    );
    expect(chars).toBeGreaterThan(0);
    expect(chars).toBeLessThan(UP_FRONT_BUDGET_CHARS);
  });

  test("a helper has none of them from the start", async () => {
    const tools = await listed("agent:agent_0001");
    expect(tools.length).toBeGreaterThan(0);
    expect(marked(tools)).toEqual([]);
  });
});
