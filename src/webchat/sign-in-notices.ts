import type { Config } from "../config/config.ts";
import { loadPortalSecret } from "../portal/token.ts";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";
import { type AccessStore, accessFor } from "./access.ts";
import { signInNotice } from "./note.ts";

/**
 * Tells each person, in Messages, that a browser signed in to their
 * conversation. The site writes down that a notice is owed before it lets the
 * browser in, and it is owed until it has been sent: a daemon that was down,
 * or Messages that did not take it, makes it late and not lost.
 */

const EVERY_MS = 5 * 60_000;
/** After a day of trying there is no way to reach them, and it is no news. */
const GIVE_UP_MS = 24 * 3_600_000;

export type SignInNoticesOptions = {
  access: AccessStore;
  /** Text one person. Resolves to whether it was sent. */
  send: (sessionKey: string, text: string) => Promise<boolean>;
  now?: () => number;
};

type Send = SignInNoticesOptions["send"];

/** For the daemon, or null when the site is off or says nothing of sign-ins. */
export function signInNoticesFor(config: Config, send: Send): SignInNotices | null {
  const { webchat, paths } = config;
  if (!webchat.enabled || !webchat.announce_sign_in) return null;
  const access = accessFor(webchat, paths.data_dir, loadPortalSecret(paths.data_dir));
  return new SignInNotices({ access, send });
}

export class SignInNotices {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending: Promise<void> | null = null;
  private again = false;

  constructor(private readonly opts: SignInNoticesOptions) {}

  start(): void {
    this.timer ??= every(EVERY_MS, "send sign-in notices", () => this.sendOwed());
    this.timer.unref?.();
    void this.sendOwed();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.opts.access.close();
  }

  /** Send what is owed. One pass at a time, or one sign-in would be told twice. */
  sendOwed(): Promise<void> {
    if (this.sending) {
      this.again = true;
      return this.sending;
    }
    this.sending = this.passes().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async passes(): Promise<void> {
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again);
    } catch (err) {
      // From a timer: what is thrown here would end the daemon.
      log.warn("webchat", "sign-in notices could not be sent", { err: String(err) });
    }
  }

  private async pass(): Promise<void> {
    const { access, now = Date.now } = this.opts;
    for (const { id, sessionKey, label, atMs } of access.owedNotices()) {
      const ago = now() - atMs;
      if (ago > GIVE_UP_MS) {
        log.error("webchat", "a sign-in was never told to its person", { session: sessionKey });
        access.settleNotice(id);
      } else if (await this.sent(sessionKey, signInNotice(label, ago))) {
        access.settleNotice(id);
      }
    }
  }

  /** One that cannot be sent stays owed, and does not hold up the ones behind it. */
  private async sent(sessionKey: string, text: string): Promise<boolean> {
    try {
      return await this.opts.send(sessionKey, text);
    } catch (err) {
      log.warn("webchat", "a sign-in notice was not sent", { err: String(err) });
      return false;
    }
  }
}
