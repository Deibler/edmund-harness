/**
 * The quick voice on OpenRouter through opencode, and the backup behind it.
 * opencode is real here and OpenRouter is a stand-in on this machine, so what
 * would be sent can be read. Those tests are skipped without opencode.
 */
import { describe, expect, test } from "bun:test";
import { FallbackQuickModel } from "../integrations/mirror/src/quick-fallback.ts";
import type { QuickModel } from "../integrations/mirror/src/quick-model.ts";
import { OpencodeQuickModel, findOpencode } from "../integrations/mirror/src/quick-opencode.ts";
import { serveQuickTools } from "../integrations/mirror/src/quick-tools.ts";
import { onItsOwnClock } from "./helpers/clock.ts";
import { until } from "./helpers/wait.ts";

type Script = (onText: (t: string) => void, onTool: () => void) => Promise<string>;

function fake(script: Script) {
  let cancel: (error: Error) => void = () => {};
  const model = {
    asked: [] as string[],
    ask(message: string, onText: (t: string) => void, onTool = () => {}) {
      model.asked.push(message);
      return new Promise<string>((resolve, reject) => {
        cancel = reject;
        script(onText, onTool).then(resolve, reject);
      });
    },
    stop: () => cancel(new Error("stopped")),
    reset: () => {},
    close: () => {},
  };
  return model satisfies QuickModel;
}

const never = () => new Promise<string>(() => {});
const says =
  (text: string): Script =>
  async (onText) => {
    onText(text);
    return text;
  };

describe("the backup", () => {
  const run = async (first: Script, patienceMs = 30) => {
    const a = fake(first);
    const b = fake(says("From the backup."));
    const both = new FallbackQuickModel(a, b, patienceMs);
    let heard = "";
    let failed = "";
    await both
      .ask("[They said]\nhello", (t) => {
        heard += t;
      })
      .catch((e) => {
        failed = e.message;
      });
    return { a, b, both, heard, failed };
  };

  test("answers once when the first fails", async () => {
    const r = await run(async () => {
      throw new Error("no host");
    });
    expect(r.heard).toBe("From the backup.");
    expect(r.b.asked).toHaveLength(1);
  });

  test(
    "answers once when the first says nothing in time",
    onItsOwnClock(async () => {
      const r = await run(never);
      expect(r.heard).toBe("From the backup.");
      expect(r.both.fallbacks).toBe(1);
    }),
  );

  test("stays out once a word has been said, even if the first then fails", async () => {
    const r = await run(async (onText) => {
      onText("Half a sent");
      throw new Error("cut off");
    });
    expect(r.heard).toBe("Half a sent");
    expect(r.failed).toBe("cut off");
    expect(r.b.asked).toHaveLength(0);
  });

  test(
    "stays out once a tool has started, so nothing is done twice",
    onItsOwnClock(async () => {
      const r = await run(async (_, onTool) => {
        onTool();
        await Bun.sleep(60);
        return "";
      });
      expect(r.b.asked).toHaveLength(0);
    }),
  );

  test("is not asked when the person says stop", async () => {
    const a = fake(never);
    const b = fake(says("No."));
    const both = new FallbackQuickModel(a, b, 10_000);
    const asked = both.ask("hello", () => {});
    both.stop();
    await expect(asked).rejects.toThrow("stopped");
    expect(b.asked).toHaveLength(0);
  });

  test("is told what was just said, when it did not hear it", async () => {
    let fail = false;
    const a = fake(async (onText) => {
      if (fail) throw new Error("gone");
      onText("Risotto.");
      return "Risotto.";
    });
    const b = fake(says("Half an hour."));
    const both = new FallbackQuickModel(a, b);
    await both.ask("[They said]\nwhat's for dinner", () => {});
    fail = true;
    await both.ask("[They said]\nhow long does that take", () => {});
    expect(b.asked[0]).toContain("what's for dinner");
    expect(b.asked[0]).toContain("Risotto.");
  });
});

const GREETING = "Are you there?";

/** An OpenRouter stand-in: a sentence and a timer call, and it keeps each request. */
function router(reply: (n: number) => object[]) {
  const requests: any[] = [];
  const greeted: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => null);
      if (!body) return new Response("{}", { status: 404 });
      const greeting = JSON.stringify(body.messages.at(-1)).includes(GREETING);
      (greeting ? greeted : requests).push(body);
      const deltas = greeting ? [{ content: "Yes." }] : reply(requests.length);
      const chunks = deltas.map(
        (delta) =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
      );
      const finish = deltas.some((d: any) => d.tool_calls) ? "tool_calls" : "stop";
      const end = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;
      return new Response(chunks.join("") + end, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    requests,
    greeted,
    url: `http://127.0.0.1:${server.port}/v1`,
    close: () => server.stop(true),
  };
}

/**
 * opencode connects to the tools at the first question and gives that two
 * seconds. On a busy machine the model is then asked with no tools, and a call
 * goes nowhere. So it is greeted until it has them.
 */
async function withTools(model: QuickModel, stand: ReturnType<typeof router>) {
  await until(async () => {
    await model.ask(GREETING, () => {});
    return stand.greeted.at(-1)?.tools?.length > 0;
  });
}

const call = (name: string, args: object) => ({
  tool_calls: [
    { index: 0, id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } },
  ],
});

describe.skipIf(!findOpencode())("the model through opencode", () => {
  test("does not say the same words again after a look-up", async () => {
    const ok = () => ({ ok: true, text: "Bins go out Tuesday night." });
    const tools = serveQuickTools({
      respond: ok,
      show_screen: ok,
      take_down: ok,
      look_up: ok,
      hand_to_edmund: ok,
      timer: ok,
    });
    const stand = router((n) =>
      n === 1
        ? [{ content: "Tuesday night." }, call("mirror_look_up", { id: "c1" })]
        : [{ content: "Tuesday " }, { content: "night." }, { content: " Recycling too." }],
    );
    const model = new OpencodeQuickModel({
      key: "test-key",
      prompt: "Answer briefly.",
      tools,
      model: "deepseek/deepseek-v4.1-flash-1214",
      baseUrl: stand.url,
    });
    try {
      let heard = "";
      await withTools(model, stand);
      await model.ask("when do the bins go out", (t) => {
        heard += t;
      });
      expect(heard).toBe("Tuesday night. Recycling too.");
      expect(stand.requests).toHaveLength(2);
    } finally {
      model.close();
      tools.close();
      stand.close();
    }
  });

  test("offers only the six tools, asks only private hosts, and says it once", async () => {
    const timers: unknown[] = [];
    const ok = () => ({ ok: true, text: "Done. Add nothing." });
    const tools = serveQuickTools({
      respond: ok,
      show_screen: ok,
      take_down: ok,
      look_up: ok,
      hand_to_edmund: ok,
      timer: (input) => {
        timers.push(input);
        return ok();
      },
    });
    const stand = router((n) =>
      n === 1
        ? [
            { content: "Ten minutes." },
            call("mirror_timer", { action: "start", minutes: 10, name: "eggs" }),
          ]
        : [{ content: "Ten minutes." }],
    );
    const model = new OpencodeQuickModel({
      key: "not-a-real-key",
      prompt: "PROMPT-MARKER",
      tools,
      model: "deepseek/deepseek-v4.1-flash-1214",
      baseUrl: stand.url,
    });
    try {
      let heard = "";
      let started = 0;
      await withTools(model, stand);
      const said = await model.ask(
        "ten minutes for the eggs",
        (t) => {
          heard += t;
        },
        () => started++,
      );
      await until(() => timers.length > 0);
      expect(said).toBe("Ten minutes.");
      expect(heard).toBe("Ten minutes.");
      expect(started).toBe(1);
      expect(timers).toEqual([{ action: "start", minutes: 10, name: "eggs" }]);
      // The sentence and the call said everything: no second step was paid for.
      expect(stand.requests.length).toBeLessThanOrEqual(2);
      const sent = stand.requests[0];
      expect(sent.tools.map((t: any) => t.function.name).sort()).toEqual(
        ["hand_to_edmund", "look_up", "respond", "show_screen", "take_down", "timer"].map(
          (n) => `mirror_${n}`,
        ),
      );
      expect(sent.provider).toEqual({
        sort: "latency",
        zdr: true,
        data_collection: "deny",
        max_price: { prompt: 1, completion: 1 },
      });
      expect(sent.reasoning).toEqual({ enabled: false });
      expect(sent.messages[0].content).toStartWith("PROMPT-MARKER");
    } finally {
      model.close();
      tools.close();
      stand.close();
    }
  });

  test("fails when the model says nothing, so the backup can answer", async () => {
    const ok = () => ({ ok: true, text: "Done." });
    const tools = serveQuickTools({
      respond: ok,
      show_screen: ok,
      take_down: ok,
      look_up: ok,
      hand_to_edmund: ok,
      timer: ok,
    });
    const stand = router(() => [{ content: "" }]);
    const model = new OpencodeQuickModel({
      key: "not-a-real-key",
      prompt: "p",
      tools,
      model: "deepseek/deepseek-v4.1-flash-1214",
      baseUrl: stand.url,
    });
    try {
      await expect(model.ask("hello", () => {})).rejects.toThrow("said nothing");
    } finally {
      model.close();
      tools.close();
      stand.close();
    }
  });
});
