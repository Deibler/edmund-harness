import type { AgentStore } from "../agents/store.ts";
import { deliverReply, setWebsiteDeliverer } from "../channels/deliver.ts";
import { sanitizeOutbound } from "../channels/sanitize-outbound.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import type { ChatDb } from "../imessage/db.ts";
import type { InboundMessage } from "../imessage/types.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import { type SessionKey, chatIdFromKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import type { startTopics } from "../topics/start.ts";
import type { WatchRuntime } from "../watch/runtime.ts";
import { mayUseWebsite } from "../webchat/admission.ts";
import { WebChannel } from "../webchat/channel.ts";
import type { PlainKeeper } from "../webchat/plain/keeper.ts";
import { plainAsker, startPlainWords } from "../webchat/plain/start.ts";
import { signInNoticesFor } from "../webchat/sign-in-notices.ts";
import { attachWebTranscript } from "../webchat/transcript.ts";

/**
 * The website.
 *
 * Inert unless [webchat].enabled: no store, no listener, no tools. A person
 * writes there in their own DM session; see src/webchat/channel.ts. The
 * site itself is served by the dashboard process (dashboard/server/chat/).
 */
export function wireWebsite(d: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  echoes: EchoCache;
  crons: CronStore;
  agentStore: AgentStore;
  interruptTurn: (key: SessionKey, reason: string) => boolean;
  watchRuntime: WatchRuntime;
  topics: ReturnType<typeof startTopics>;
  deliver: (key: SessionKey, msg: InboundMessage) => void;
}) {
  const { config, state, chatDb, echoes, crons, agentStore, interruptTurn, watchRuntime } = d;
  const { topics, deliver } = d;
  // His notes and task names in plain words, for whoever has the page open.
  let plainWords: PlainKeeper | null = null;
  const askPlain = config.webchat.enabled ? plainAsker(config) : null;
  const signInNotices = signInNoticesFor(config, async (key, text) => {
    const chatGuid = state.getSession(key)?.chatGuid || `any;-;${chatIdFromKey(key)}`;
    const to = { to: chatIdFromKey(key), isGroup: false };
    return (await deliverReply({ ...to, chatGuid, text }, config, echoes)).sent > 0;
  });
  const website = config.webchat.enabled
    ? new WebChannel({
        askPlain,
        dataDir: config.paths.data_dir,
        maxMessageChars: config.webchat.max_message_chars,
        admits: (key) => mayUseWebsite(config, key),
        chatGuidFor: (key) => state.getSession(key)?.chatGuid,
        deliver,
        interrupt: (key) => interruptTurn(key, "stopped from the website"),
        presentable: (key, text, unchecked) =>
          watchRuntime.watch.mayShow(key, unchecked) ? sanitizeOutbound(text) : null,
        // The watch's own words are read from texts only: a browser left open
        // must not be able to answer an alert.
        notHere: (key, text) =>
          /^\s*lockdown(\s+off)?[\s.!]*$/i.test(text) && watchRuntime.operatorSaid(key, text)
            ? "LOCKDOWN works only as a text. Send it to Edmund in Messages."
            : null,
        opened: (key) => {
          topics?.opened(key);
          return plainWords?.opened(key);
        },
        announceDevice: () => void signInNotices?.sendOwed(),
      })
    : null;
  if (website && askPlain) {
    plainWords = startPlainWords(config, website.store.db, { agents: agentStore, crons }, askPlain);
  }
  if (website) {
    attachWebTranscript(chatDb, config, config.paths.data_dir);
    setWebsiteDeliverer((key, markdown) => website.reply(key, markdown));
  }
  return {
    website,
    signInNotices,
    stop: () => {
      setWebsiteDeliverer(null);
      topics?.close();
      plainWords?.close();
      website?.close();
      signInNotices?.stop();
    },
  };
}
