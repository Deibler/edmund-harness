/** What is written down of an agent's work for whoever watches it, from each CLI. */
import { describe, expect, test } from "bun:test";
import { doingsIn, inPlainWords } from "../src/agents/record.ts";

const use = (name: string, input: object, more: object = {}) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", name, input }] },
  ...more,
});

describe("a command", () => {
  test("is said as the file it is about, or the program it runs", () => {
    const on = (command: string) => {
      const { tool, on } = inPlainWords(command);
      return `${tool} ${on}`.trim();
    };
    expect(on("cat > src/plan.md <<'E'\nsecret\nE")).toBe("write plan.md");
    expect(on("cd /tmp/work && sed -n 1,20p notes/costs.csv")).toBe("read costs.csv");
    expect(on("ls -la")).toBe("read");
    expect(on("python3 make_sheet.py --title 'Costs'")).toBe("bash make_sheet.py");
    expect(on("ffmpeg -version")).toBe("bash ffmpeg");
  });

  test("never shows a key that was typed into it", () => {
    for (const command of [
      "API_KEY=sk-live-123 curl -s https://api.example.com/v1",
      "curl -H 'Authorization: Bearer sk-live-123' https://api.example.com",
      "cd /tmp && TOKEN=sk-live-123 bun run.ts",
      "export TOKEN=sk-live-123; bun run.ts",
      "echo sk-live-123 | pbcopy",
    ]) {
      expect(JSON.stringify(doingsIn(use("Bash", { command })))).not.toContain("sk-live-123");
    }
  });
});

describe("an event", () => {
  test("is what was said or done, from each of the three CLIs", () => {
    const said = {
      type: "assistant",
      message: { content: [{ type: "text", text: " Found it. " }] },
    };
    expect(doingsIn(said)).toEqual([{ kind: "said", text: "Found it." }]);
    expect(doingsIn(use("Read", { file_path: "/a/b/plan.md" }))).toEqual([
      { kind: "did", tool: "Read", on: "plan.md" },
    ]);
    const grok = { type: "tool_call", subtype: "started" };
    expect(
      doingsIn({ ...grok, tool_call: { readToolCall: { args: { path: "/a/plan.md" } } } }),
    ).toEqual([{ kind: "did", tool: "read", on: "plan.md" }]);
    const item = (type: string, item: object) => ({ type, item });
    expect(doingsIn(item("item.completed", { type: "agent_message", text: "Done." }))).toEqual([
      { kind: "said", text: "Done." },
    ]);
    expect(doingsIn(item("item.started", { type: "web_search", query: "tents" }))).toEqual([
      { kind: "did", tool: "web_search", on: "tents" },
    ]);
  });

  test("an address goes without its query, and a helper's own work is not the agent's", () => {
    const page = use("WebFetch", { url: "https://www.example.com/list?key=abc" });
    expect(doingsIn(page)).toEqual([{ kind: "did", tool: "WebFetch", on: "example.com/list" }]);
    expect(doingsIn(use("Read", { file_path: "/a" }, { parent_tool_use_id: "toolu_1" }))).toEqual(
      [],
    );
    for (const odd of [null, 3, {}, { type: "assistant" }, { type: "tool_call" }]) {
      expect(doingsIn(odd)).toEqual([]);
    }
  });
});
