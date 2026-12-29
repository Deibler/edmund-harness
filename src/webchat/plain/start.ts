import type { Database } from "bun:sqlite";
import type { AgentStore } from "../../agents/store.ts";
import type { Config } from "../../config/config.ts";
import type { CronStore } from "../../cron/store.ts";
import { visibleJobs } from "../../cron/visible.ts";
import { runModelOneShot } from "../../model/one-shot.ts";
import { loadPersona } from "../../model/persona.ts";
import { isOperatorDm } from "../../security/policy.ts";
import { type SessionKey, chatIdFromKey } from "../../sessions/key.ts";
import { recordSpend } from "../../spend/ledger.ts";
import { log } from "../../util/log.ts";
import { PlainKeeper } from "./keeper.ts";
import { readNotebook } from "./notebook.ts";
import { reminderItems } from "./reminders.ts";
import { PlainStore } from "./store.ts";
import { taskItems } from "./tasks.ts";
import type { AskPlain, PlainItem } from "./words.ts";

const TIMEOUT_MS = 90_000;
/** As many tasks as the website lists. */
export const TASKS_SHOWN = 120;

type PlainSources = { agents: Pick<AgentStore, "list">; crons: Pick<CronStore, "listForPortal"> };

/** Everything about a conversation that the website shows in plain words. */
function plainItems(
  config: Config,
  { agents, crons }: PlainSources,
  sessionKey: string,
): PlainItem[] {
  const body = loadPersona(null, chatIdFromKey(sessionKey as SessionKey)).person?.body ?? "";
  const notes = readNotebook(body).flatMap((part) =>
    part.notes.map(
      ({ key, about, text }): PlainItem => ({
        key,
        kind: "note",
        text: `(${part.heading}) ${about ? `${about}: ` : ""}${text}`,
      }),
    ),
  );
  const operator = isOperatorDm(config, sessionKey);
  const seen = [...reminderItems(visibleJobs(crons, sessionKey), operator), ...notes];
  if (!operator) return seen;
  return [...seen, ...taskItems(agents.list({ within: sessionKey, limit: TASKS_SHOWN }))];
}

/** Null when it is turned off (`[webchat].words_model = ""`). */
export function plainAsker(config: Config): AskPlain | null {
  const model = config.webchat.words_model.trim();
  if (!model) return null;
  return async ({ sessionKey, system, input }) => {
    const args = ["--model", model, "--effort", "low", "--system-prompt", system];
    const r = await runModelOneShot({ args, input, timeoutMs: TIMEOUT_MS });
    recordSpend(config.paths.data_dir, {
      sessionKey,
      subsystem: "plain-words",
      model: r.model ?? model,
      costUsd: r.costUsd,
      planTokens: r.planTokens,
      durMs: r.durationMs,
    });
    if (!r.ok) log.warn("webchat", "plain words were not written", { err: r.error });
    return r.ok ? r.text : null;
  };
}

export const startPlainWords = (
  config: Config,
  db: Database,
  from: PlainSources,
  ask: AskPlain,
): PlainKeeper =>
  new PlainKeeper({
    store: new PlainStore(db),
    items: (key) => plainItems(config, from, key),
    ask,
  });
