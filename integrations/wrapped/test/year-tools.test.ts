import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withYearTools, yearArchive } from "../src/research.ts";

test("the real stdio server follows leads in a single year, with no persistent archive", async () => {
  const progress: string[] = [];
  const archive = yearArchive(
    {
      sessionKey: "imessage:dm:+15550102500",
      audience: "fiction",
      year: 2026,
      until: Date.parse("2026-12-01"),
      recentDays: 0,
      notes: "map legend",
      projects: ["book"],
      lines: [
        { id: 7, at: Date.parse("2025-10-11"), text: "old map", fromMe: false },
        { id: 13, at: Date.parse("2026-01-10"), text: "A creek on the map", fromMe: false },
        {
          id: 19,
          at: Date.parse("2026-11-19"),
          text: "Back to the creek with a pencil",
          fromMe: false,
        },
      ],
    },
    (stage) => progress.push(stage),
  );
  let socket = "";
  await withYearTools(archive, async (config) => {
    expect(config).not.toContain("15550102500");
    const { command, args } = JSON.parse(config).mcpServers.year;
    socket = args[1];
    const client = new Client({ name: "wrapped-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command, args }));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "read_exchange",
        "read_notes",
        "search_year",
      ]);
      expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError) throw Error("Year tool failed");
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      };
      expect((await call("search_year", { phrases: [] })).total).toBe(2);
      expect((await call("read_notes", {})).text).toContain("map legend");
      const search = await call("search_year", { phrases: ["map"] });
      expect(search.total).toBe(1);
      const read = await call("read_exchange", { id: search.results[0].id, radius: 0 });
      expect(read.text).toContain("creek");
      const follow = await call("search_year", { phrases: ["creek"], from: "2026-10-01" });
      expect(follow.results[0].id).toBe(19);
      expect(archive.studied([19])).toBe(false);
      await call("read_exchange", { id: 19 });
      expect(archive.studied([19])).toBe(true);
      expect(progress.join(" ")).not.toContain("creek");
    } finally {
      await client.close();
    }
  });
  expect(existsSync(socket)).toBe(false);
});
