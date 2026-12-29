/**
 * The process that holds the recall index. The daemon starts it and asks it
 * over the pipe between them (src/memory/recall-client.ts); a conversation's
 * `semantic_search` asks it over a local socket (src/memory/recall-socket.ts).
 */
import { loadConfig } from "../config/config.ts";
import { setEmbedHealthHook, trimTransformerEmbeddingWorkers } from "../memory/embed-provider.ts";
import type { FromRecall, RecallQuestion, ToRecall } from "../memory/recall-asks.ts";
import { recallSocketPath, serveToolSearches } from "../memory/recall-socket.ts";
import { installLogSinkFromEnv } from "../util/log-sink.ts";
import { type RecallIndex, openRecallIndex } from "./recall-index.ts";

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

function reply(message: FromRecall): void {
  // The daemon may already be gone; the disconnect ends this process.
  try {
    process.send?.(message);
  } catch {}
}

function hear(index: RecallIndex, asked: ToRecall): void {
  if (asked.what === "warm") index.warm();
  else if (asked.what === "trim") trimTransformerEmbeddingWorkers();
  else if (asked.what === "prepare") index.prepare(asked.text);
  else void answer(index, asked);
}

async function answer(index: RecallIndex, asked: RecallQuestion): Promise<void> {
  const { id } = asked;
  try {
    const found =
      asked.what === "tick" ? await index.tick() : await index.recall(asked.text, asked.opts);
    reply({ id, ok: true, answer: found });
  } catch (error) {
    reply({ id, ok: false, error: describe(error) });
  }
}

// Never outlive the daemon: its end closes the pipe, however it ended. The
// socket is left as it is, because the next daemon's process may have bound
// its own at that path by now.
process.on("disconnect", () => process.exit(0));
installLogSinkFromEnv("recall[index] ", { echo: false });
const config = loadConfig();
setEmbedHealthHook((outage) => reply({ outage }));
const index = openRecallIndex(config);
serveToolSearches(recallSocketPath(config.paths.data_dir), (ask) => index.search(ask));
process.on("message", (asked: ToRecall) => hear(index, asked));
reply({ ready: true });
