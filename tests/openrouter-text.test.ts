/** The one request a small background helper makes: where it may go, and what comes back. */
import { describe, expect, test } from "bun:test";
import { askOpenRouter } from "../src/model/openrouter-text.ts";

const ask = async (answer: () => Response | Promise<Response>, apiKey = "test-key") => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const result = await askOpenRouter({
    apiKey,
    model: "vendor/small",
    system: "Sort.",
    input: "Messages",
    schema: { type: "object" },
    timeoutMs: 1_000,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return answer();
    }) as unknown as typeof fetch,
  });
  return { result, sent };
};
const reply = (content: string | null, more: object = {}) =>
  Response.json({
    choices: [{ finish_reason: "stop", message: { content } }],
    usage: { cost: 0.0001 },
    ...more,
  });

describe("a question to a small model", () => {
  test("goes only to hosts that keep nothing, and asks for the shape", async () => {
    const { result, sent } = await ask(() => reply(' {"topics":[]} '));
    expect(result).toMatchObject({ text: '{"topics":[]}', error: null, costUsd: 0.0001 });
    expect(sent[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent[0]!.body).toMatchObject({
      model: "vendor/small",
      provider: { zdr: true, data_collection: "deny", require_parameters: true },
      reasoning: { enabled: false },
      response_format: { type: "json_schema", json_schema: { strict: true } },
    });
  });

  test("says why there is no answer, and never throws", async () => {
    expect((await ask(() => new Response("no", { status: 402 }))).result).toMatchObject({
      text: null,
      error: "HTTP 402",
    });
    // Paid for all the same, so the cost is still booked.
    expect((await ask(() => reply(null))).result).toMatchObject({ text: null, costUsd: 0.0001 });
    expect((await ask(() => new Response("<html>"))).result.text).toBeNull();
    const down = await ask(() => Promise.reject(new Error("offline")));
    expect(down.result).toMatchObject({ text: null, error: "offline" });
  });

  test("is not asked without a key", async () => {
    const { result, sent } = await ask(() => reply("{}"), "");
    expect(result.error).toContain("no OpenRouter key");
    expect(sent).toEqual([]);
  });
});
