import type { Config } from "../config/config.ts";
import { StateStore } from "../sessions/store.ts";
import { type Standing, skillStanding } from "./standing.ts";
import { readUsageEvents } from "./usage.ts";
import { skillVersion, versionSince } from "./version.ts";

/**
 * A conversation's standing with a skill, read from the records: the reads
 * in the usage log, the skill's version on disk, and when the conversation's
 * memory last restarted. `standing.ts` is the rule; this is where its inputs
 * come from. Used by the list of skills, the note beside a tool's result and
 * the suggester, so all three mean the same thing by "in front of the chat".
 */

export type StandingDeps = {
  config: Config;
  dataDir: string;
  sessionKey: string;
  /** Where the skills are. Only tests say; the catalog knows otherwise. */
  skillsRoot?: string;
  /**
   * When the conversation's memory last restarted, from a caller that
   * already holds the session store (the daemon). Left out, it is read by
   * opening the store for the one number, which is right for a tool server
   * and wasteful on every incoming message.
   */
  restartMs?: number;
};

/** When this conversation's memory last restarted. 0 when it never has, or cannot be read. */
function lastRestartMs(dataDir: string, sessionKey: string): number {
  let store: StateStore | null = null;
  try {
    store = new StateStore(dataDir);
    return store.getLastCompactAtMs(sessionKey);
  } catch {
    return 0;
  } finally {
    store?.close?.();
  }
}

export type SkillStandingReader = (skill: {
  name: string;
  dir: string;
}) => { standing: Standing; v: string; sinceMs: number; restartMs: number } | null;

/** Read once what every standing needs, then answer for as many skills as asked. */
export function standingReader(deps: StandingDeps): SkillStandingReader {
  const events = readUsageEvents(deps.dataDir).filter((e) => e.session === deps.sessionKey);
  const restartMs = deps.restartMs ?? lastRestartMs(deps.dataDir, deps.sessionKey);
  return (skill) => {
    const version = skillVersion(skill.dir);
    if (!version) return null;
    const sinceMs = versionSince(deps.dataDir, skill.name, version);
    const standing = skillStanding({
      events,
      session: deps.sessionKey,
      freshRun: process.env.EDMUND_FRESH_RUN,
      skill: skill.name,
      current: { v: version.v, sinceMs },
      restartMs,
    });
    return { standing, v: version.v, sinceMs, restartMs };
  };
}
