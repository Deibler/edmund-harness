import type { Config } from "../config/config.ts";
import { StateStore } from "../sessions/store.ts";
import { visibleSkills } from "../skills/catalog.ts";
import {
  type Standing,
  recordTold,
  skillStanding,
  standingNote,
  wasTold,
} from "../skills/standing.ts";
import { readUsageEvents, usageRetentionDays } from "../skills/usage.ts";
import { skillVersion, versionSince } from "../skills/version.ts";
import { log } from "../util/log.ts";
import type { ToolResult } from "./tools/types.ts";

/**
 * A conversation's standing with its skills, as the tool server reads it,
 * and the one line that goes beside a tool's result when the tool's skill is
 * not in front of the conversation.
 *
 * The line replaces prose. Each integration's instructions said "read the
 * skill before you use these tools", and the system prompt argued for
 * checking the catalogue; conversation turns that loaded a skill still fell
 * from 2.3% to 1.0% over three months, and on 2026-11-30 fifteen print
 * slices were made by two chats whose copy of the printing skill had been
 * compacted away. A sentence in a prompt cannot know that. This does: it
 * runs at the call, and says what is true of this conversation right now.
 *
 * Nothing here stops or changes a call, and every failure in it is
 * swallowed: a tool's answer is never worth losing to a note about it.
 */

type Deps = {
  config: Config;
  dataDir: string;
  sessionKey: string;
  /** Where the skills are. Only tests say; the catalog knows otherwise. */
  skillsRoot?: string;
  /** The clock. Only tests say. */
  now?: () => number;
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
export function standingReader(deps: Deps): SkillStandingReader {
  const events = readUsageEvents(deps.dataDir).filter((e) => e.session === deps.sessionKey);
  const restartMs = lastRestartMs(deps.dataDir, deps.sessionKey);
  return (skill) => {
    const version = skillVersion(skill.dir);
    if (!version) return null;
    const sinceMs = versionSince(deps.dataDir, skill.name, version);
    const standing = skillStanding({
      events,
      session: deps.sessionKey,
      skill: skill.name,
      current: { v: version.v, sinceMs },
      restartMs,
    });
    return { standing, v: version.v, sinceMs, restartMs };
  };
}

function retentionDays(config: Config): number {
  return usageRetentionDays(config.skill_curator.retire_unused_after_days);
}

/**
 * Makes the function that adds the line. `toolSkills` says which skills are
 * the playbook for which tools; it comes from the integrations' manifests and
 * from each tool's own `skill` field, never from a list kept here.
 *
 * The line is added once for a conversation, a skill and a text of it, until
 * the conversation's memory restarts. A call is logged with its standing
 * every time, told or not: of the calls of a tool that has a skill, how many
 * were made with the skill in front of the conversation is the measure that
 * a count of reads never was.
 */
export function skillAnnotator(
  deps: Deps & {
    toolSkills: ReadonlyMap<string, readonly string[]>;
    /** False where the session has no `read_skill`: a line naming a tool it lacks helps nobody. */
    canRead: boolean;
  },
): (toolName: string, result: ToolResult) => ToolResult {
  return (toolName, result) => {
    try {
      const skills = deps.toolSkills.get(toolName);
      if (!deps.canRead || !skills?.length) return result;
      const visible = new Map(visibleSkills(deps).map((s) => [s.name, s]));
      const read = standingReader(deps);
      const lines: string[] = [];
      for (const name of skills) {
        const skill = visible.get(name);
        const at = skill ? read(skill) : null;
        if (!skill || !at) continue;
        const note = standingNote(name, at.standing, retentionDays(deps.config));
        // Given once, and only when that can be written down: a note that
        // cannot be remembered would be given on every call.
        const give =
          note !== null &&
          !wasTold(deps.dataDir, deps.sessionKey, name, at.v, at.restartMs) &&
          recordTold(deps.dataDir, deps.sessionKey, name, at.v, deps.now?.() ?? Date.now());
        log.info("tool", "skill standing", {
          tool: toolName,
          skill: name,
          standing: at.standing.state,
          told: give ? "yes" : "no",
        });
        if (note && give) lines.push(note);
      }
      if (lines.length === 0) return result;
      return {
        ...result,
        content: [...result.content, { type: "text" as const, text: lines.join("\n") }],
      };
    } catch {
      return result;
    }
  };
}
