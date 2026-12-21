// The model process only gets the address of a temporary, single-run socket.
// It never receives a database path, a recipient identifier or a delivery tool.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { yearTools } from "../src/year-tools.ts";
const server = new McpServer({ name: "year", version: "1.0.0" });
for (const [name, tool] of Object.entries(yearTools)) {
  server.registerTool<Record<string, never>, typeof tool.inputSchema>(
    name,
    { ...tool, annotations: { readOnlyHint: true, openWorldHint: false } },
    async (args: unknown) => {
      const result = await fetch("http://localhost/read", {
        unix: Bun.argv[2]!,
        method: "POST",
        body: JSON.stringify({ name, args }),
      });
      return {
        content: [{ type: "text" as const, text: await result.text() }],
        isError: !result.ok,
      };
    },
  );
}
await server.connect(new StdioServerTransport());
