import type { Config } from "../config/config.ts";
import { activeFreshRun } from "../model/runner.ts";
import { snapshotPathFor, subjectCoverage } from "../model/subject-freeze.ts";
import { subjectPathForSession } from "../persona/after-compaction.ts";
import { SettledBeside } from "../persona/settled-beside.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { log } from "../util/log.ts";

/** What a conversation has settled, put back in view when a message or a tool result names it. */
export function wireSettled(d: { config: Config; state: StateStore }) {
  const { config, state } = d;
  const settledBeside = new SettledBeside({
    pathFor: subjectPathForSession,
    lastCompactAtMs: (sessionKey) => state.getLastCompactAtMs(sessionKey as SessionKey),
    coverage: (sessionKey) =>
      subjectCoverage(
        snapshotPathFor(config.paths.data_dir, sessionKey),
        state.getLastCompactAtMs(sessionKey),
      ),
  });

  return {
    /** The note that goes beside a tool result naming something settled. */
    beside: (
      sessionKey: string,
      call: { tool: string; input: Record<string, unknown> },
      response: unknown,
    ): string | null => {
      const shown = settledBeside.note(
        sessionKey,
        call.tool,
        call.input,
        response,
        activeFreshRun(sessionKey),
      );
      if (!shown) return null;
      log.info("settled", "settled shown", {
        session: sessionKey,
        tool: call.tool,
        entries: shown.entries.map((e) => `${e.date} [${e.status}] ${e.about}`),
        archived: shown.entries.filter((e) => e.archived).length,
      });
      return shown.note;
    },
    /** The note for a message that names something settled. */
    named: (sessionKey: SessionKey, text: string): string | null => {
      const shown = settledBeside.forMessage(sessionKey, text);
      if (!shown) return null;
      log.info("settled", "settled shown", {
        session: sessionKey,
        tool: "(incoming message)",
        entries: shown.entries.map((e) => `${e.date} [${e.status}] ${e.about}`),
        archived: shown.entries.filter((e) => e.archived).length,
      });
      return shown.note;
    },
  };
}
