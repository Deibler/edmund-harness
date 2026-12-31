import { join, resolve } from "node:path";
import type { AgentStore } from "../agents/store.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import { IdeationObserver } from "../ideation/observer.ts";
import { IdeationStore } from "../ideation/store.ts";
import type { ChatDb } from "../imessage/db.ts";
import { PersonMaintainer } from "../persona/maintainer-observer.ts";
import type { MaintenanceDeps } from "../persona/maintainer.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { SkillCurator } from "../skills/curator-observer.ts";
import { SmsStore } from "../sms/store.ts";
import { REPO_ROOT } from "../util/daemon-restart.ts";

/** What reads conversations afterwards: the notes on people, the unasked pages, the skills worth keeping. */
export function wireObservers(d: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  crons: CronStore;
  agentStore: AgentStore;
  isLeftAlone: (key: SessionKey) => boolean;
}) {
  const { config, state, chatDb, contacts, crons, agentStore, isLeftAlone } = d;
  const maintenanceDeps: MaintenanceDeps = {
    config,
    state,
    chatDb,
    contacts,
    crons,
    isExcludedSession: isLeftAlone,
  };
  const personMaintainer = new PersonMaintainer(maintenanceDeps);
  // Pages built unasked for an interest someone keeps coming back to
  // (src/ideation/). Reply-triggered like the maintainer; built only when
  // [ideation] is on, so a deployment without it creates nothing.
  const ideationObserver = config.ideation.enabled
    ? new IdeationObserver({
        config,
        chatDb,
        contacts,
        store: new IdeationStore(config.paths.data_dir),
        agents: agentStore,
        // Its own handle on the transcript: the channel's store is made
        // later, and this only reads.
        sms: config.sms.enabled ? new SmsStore(config.paths.data_dir) : null,
        isExcludedSession: isLeftAlone,
      })
    : undefined;
  // Cross-conversation skill curation. Unlike the person maintainer this is
  // not reply-triggered — its whole premise is the pattern no single
  // conversation can see — so it runs on a wall clock and persists its own
  // last-run stamp, which is what keeps a daemon that restarts twice a day
  // from getting two passes out of it.
  const skillCurator = new SkillCurator({
    config,
    dataDir: config.paths.data_dir,
    skillsRoot: join(REPO_ROOT, "skills"),
    dbPath: resolve(config.paths.data_dir, "state", config.skills_marketplace.installed_db),
    consentDbPath: resolve(config.paths.data_dir, "state", config.public_skills.consent_db),
    contacts,
    chatDb,
  });
  skillCurator.start();
  return { maintenanceDeps, personMaintainer, ideationObserver, skillCurator };
}
