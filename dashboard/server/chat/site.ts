import { Context } from "hono";
import type { Config } from "../../../src/config/config.ts";
import { loadPortalSecret } from "../../../src/portal/token.ts";
import { nobodysPages } from "../../../src/sessions/blocked.ts";
import { TopicStore } from "../../../src/topics/store.ts";
import { withAccessLog } from "../../../src/util/access-log.ts";
import { withCrowdLimit } from "../../../src/web/crowd.ts";
import { accessFor } from "../../../src/webchat/access.ts";
import {
  type Refusal,
  groupRefusal,
  siteOrigin,
  websiteRefusal,
} from "../../../src/webchat/admission.ts";
import { DoorClient } from "../../../src/webchat/door.ts";
import { WebChatStore } from "../../../src/webchat/store.ts";
import { attachWebTranscript } from "../../../src/webchat/transcript.ts";
import { getConfig } from "../config.ts";
import { chatApp } from "./app.ts";
import type { ChatDeps } from "./deps.ts";
import { deviceOf, groupOf } from "./guard.ts";

const door = {
  name: "webchat",
  closed: nobodysPages("who may use it is asked at every request (webchat/admission.ts)"),
};

/**
 * Start the website on a port of its own, on loopback: the only way in from
 * outside is the tunnel that names it. Null when it is off or has no address
 * it may use.
 */
export function startChatSite(
  shared: Omit<
    ChatDeps,
    "origin" | "refuses" | "refusesGroup" | "secret" | "store" | "topics" | "access" | "door"
  >,
): { stop: () => void } | null {
  const { config, dataDir, chatDb } = shared;
  const { webchat } = config;
  if (!webchat.enabled) return null;
  const origin = siteOrigin(config);
  if (!origin) {
    console.warn(
      "[webchat] not started: [webchat] origin must be an https address used by nothing else here",
    );
    return null;
  }
  const store = new WebChatStore(dataDir);
  const topics = new TopicStore(dataDir);
  attachWebTranscript(chatDb, config, dataDir);
  const secret = loadPortalSecret(dataDir);
  const access = accessFor(webchat, dataDir, secret);
  const deps: ChatDeps = {
    ...shared,
    origin,
    refuses: admission(config, websiteRefusal),
    refusesGroup: admission(config, groupRefusal),
    secret,
    store,
    topics,
    access,
    door: new DoorClient(dataDir),
  };
  const app = chatApp(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: webchat.port,
    maxRequestBodySize: (webchat.max_upload_mb + 1) * 1024 * 1024,
    fetch: withCrowdLimit("webchat", withAccessLog(door, app.fetch), {
      evenSo: (req) => {
        const asked = new Context(req);
        return deviceOf(asked, deps) !== null || groupOf(asked, deps) !== null;
      },
    }),
    idleTimeout: 0,
  });
  console.log(`[webchat] ${origin} on 127.0.0.1:${server.port}`);
  return {
    stop: () => {
      server.stop(true);
      access.close();
      topics.close();
      store.close();
    },
  };
}

/**
 * Who may use the site, by the config file as it is now: someone taken off
 * the allowlist is out within a second, with no restart. While the file does
 * not read as a config, the last one that did decides.
 */
export function admission(
  started: Config,
  refusal: (config: Config, sessionKey: string) => Refusal | null,
  read: () => Config = getConfig,
): (sessionKey: string) => Refusal | null {
  let config = started;
  return (sessionKey) => {
    try {
      config = read();
    } catch {
      // Being edited, or broken: the dashboard's own page says so.
    }
    return refusal(config, sessionKey);
  };
}
