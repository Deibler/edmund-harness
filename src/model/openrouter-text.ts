/**
 * One question to a small model on OpenRouter, answered in a given shape.
 *
 * For background helpers that read a lot and decide little. The CLIs start a
 * process and carry their own prompt for each call; this is one request. Only
 * hosts that keep nothing and train on nothing are used (`zdr`,
 * `data_collection`), and among those the cheapest: what goes out is what
 * people said to Edmund.
 */

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const MAX_TOKENS = 8_000;

export type OpenRouterQuestion = {
  apiKey: string;
  model: string;
  system: string;
  input: string;
  schema: object;
  timeoutMs: number;
  fetch?: typeof fetch;
};

export type OpenRouterAnswer = {
  /** The answer as JSON text, or null with the reason in `error`. */
  text: string | null;
  error: string | null;
  costUsd: number;
  durationMs: number;
};

export async function askOpenRouter(q: OpenRouterQuestion): Promise<OpenRouterAnswer> {
  const startedAt = Date.now();
  const done = (text: string | null, error: string | null, costUsd = 0): OpenRouterAnswer => ({
    text,
    error,
    costUsd,
    durationMs: Date.now() - startedAt,
  });
  if (!q.apiKey) return done(null, "no OpenRouter key ([keys].openrouter)");
  try {
    const res = await (q.fetch ?? fetch)(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${q.apiKey}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(q.timeoutMs),
      body: JSON.stringify({
        model: q.model,
        messages: [
          { role: "system", content: q.system },
          { role: "user", content: q.input },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "answer", strict: true, schema: q.schema },
        },
        reasoning: { enabled: false },
        max_tokens: MAX_TOKENS,
        provider: { zdr: true, data_collection: "deny", require_parameters: true, sort: "price" },
      }),
    });
    if (!res.ok) return done(null, `HTTP ${res.status}`);
    const body = (await res.json()) as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string | null } }>;
      usage?: { cost?: number };
    };
    const cost = typeof body.usage?.cost === "number" ? body.usage.cost : 0;
    const choice = body.choices?.[0];
    const text = choice?.message?.content?.trim();
    if (!text) return done(null, `no answer (${choice?.finish_reason ?? "empty"})`, cost);
    return done(text, null, cost);
  } catch (err) {
    return done(null, (err as Error).message.slice(0, 200));
  }
}
