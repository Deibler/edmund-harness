/**
 * Who is blocked: the one place it is decided, for everything that asks.
 *
 * `[allowlist] blocked` in config.toml names people by number or address.
 * While someone is on it nothing of theirs runs, is sent or is served, and
 * nothing of theirs is deleted: their files, notes, links and jobs are where
 * they were, and work again when the line is taken out.
 *
 * It is enforced where everything of a kind already passes, never in a
 * feature, so a new feature is covered without knowing this file exists:
 *
 *   a message comes in   gating/allowlist.ts, channels/pipeline.ts
 *   a turn starts        model/runner.ts
 *   a job comes due      cron/store.ts (nextDue)
 *   work is picked up    sessions/store.ts (the recovery and outbox lists)
 *   something is sent    imessage/bridge/ops.ts, sms/sender.ts
 *   a call               calls/policy.ts
 *   a page is served     util/access-log.ts (`closed`), which every server states
 *
 * `tests/blocked-everywhere.test.ts` holds both halves: that those places
 * ask, and that nothing goes round them.
 *
 * The file is read again when it changes, in every process, so a block takes
 * hold and lifts without a restart. That is why this reads the file itself
 * and takes no config: a config object is what the file said at start.
 *
 * Nobody is told. A blocked person hears nothing at all, and once unblocked
 * they are not told why (sessions/blocked-before.ts).
 */
import { dirname, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { ConfigSchema, resolveConfigPath } from "../config/config.ts";
import { liveFile } from "../util/live-file.ts";
import { log } from "../util/log.ts";
import { chatIdFromKey, normalizeHandle } from "./key.ts";

/** The parts of config.toml this needs. */
const BlockedSchema = ConfigSchema.pick({ allowlist: true, contacts: true, paths: true });
type BlockedConfig = { blocked: readonly string[]; contacts?: readonly { handles: string[] }[] };

type People = ReadonlySet<string>;
type Said = { people: People; dataDir: string };

const inConfig = liveFile<Said>(
  () => resolve(process.env.EDMUND_CONFIG_PATH ?? "./config.toml"),
  (text, path) => {
    const { allowlist, contacts, paths } = BlockedSchema.parse(parseToml(text));
    return {
      people: peopleIn({ blocked: allowlist.blocked, contacts }),
      dataDir: resolveConfigPath(paths.data_dir, dirname(path)),
    };
  },
  { people: new Set(), dataDir: resolve("./data") },
);

/** Set by a test in place of the file. */
let fixed: { value: Said; changedMs: number } | null = null;

/** What the config says now, and when it was last saved. */
export const saidNow = (): { value: Said; changedMs: number } => fixed ?? inConfig();
const current = (): People => saidNow().value.people;

/** A number the way people write it: ten digits are a US number without its +1. */
function asHandle(written: string): string {
  const handle = normalizeHandle(written);
  if (/^\d{10}$/.test(handle)) return `+1${handle}`;
  return /^1\d{10}$/.test(handle) ? `+${handle}` : handle;
}

/** A number, a short code or an email address, as chat.db and Twilio write them. */
const isAddress = (handle: string): boolean => /^\+?\d{3,15}$|^[^@\s:;]+@[^@\s]+$/.test(handle);

/** Everybody named, under every handle `[[contacts]]` has for them. */
function peopleIn({ blocked, contacts = [] }: BlockedConfig): People {
  const named = new Set(blocked.map(asHandle));
  for (const handle of named) {
    if (!isAddress(handle)) {
      log.warn(
        "blocked",
        "an entry of [allowlist] blocked is no number or address: it blocks nobody",
        {
          entry: handle,
        },
      );
    }
  }
  const all = new Set(named);
  for (const contact of contacts) {
    const handles = contact.handles.map(asHandle);
    if (handles.some((h) => named.has(h))) for (const h of handles) all.add(h);
  }
  return all;
}

/**
 * The one person something is addressed to, as a handle: from a handle, a
 * conversation's key (or a task's), or a direct chat's GUID. Null for a
 * group, a sub-agent, the mirror: those are nobody's in particular.
 */
export function personOf(who: string): string | null {
  if (who.includes(";+;")) return null;
  const direct = who.indexOf(";-;");
  const id = direct >= 0 ? who.slice(direct + 3) : chatIdFromKey(who);
  const handle = normalizeHandle(id.replace(/^sms:(?=\+)/, ""));
  return isAddress(handle) ? handle : null;
}

/**
 * Whether this is somebody who is blocked. Takes whatever the caller has: a
 * handle, a session key, a direct chat's GUID. A group is never blocked; the
 * people in it are, one by one, when they write.
 */
export function isBlocked(who: string | null | undefined): boolean {
  if (!who) return false;
  const blocked = current();
  if (blocked.size === 0) return false;
  const handle = personOf(who);
  return handle !== null && blocked.has(handle);
}

/** False nearly always: lets a caller skip the work of finding out whose something is. */
export const anyoneBlocked = (): boolean => current().size > 0;

/** Every blocked handle, sorted, for what has to be told and cannot ask. */
export const blockedPeople = (): string[] => [...current()].sort();

/** Whose a page is: one conversation, everybody who shares it, or nobody in particular. */
export type PageOwner = string | readonly string[] | false | null | undefined;

/**
 * A server's `closed` (util/access-log.ts): its pages are not there while
 * everybody they belong to is blocked. One that several people share stays up
 * for the rest of them. `ownerOf` is not asked while nobody is blocked.
 */
export function closedToBlocked(ownerOf: (url: URL) => PageOwner): (url: URL) => boolean {
  return (url) => {
    if (!anyoneBlocked()) return false;
    const owner = ownerOf(url);
    const owners = typeof owner === "string" ? [owner] : owner || [];
    return owners.length > 0 && owners.every(isBlocked);
  };
}

/** `closed` for a server none of whose pages are one person's, and why that is so. */
export const nobodysPages =
  (_why: string): ((url: URL) => boolean) =>
  () =>
    false;

/** Said to the model with every refusal: the reason is the operator's, not for a conversation. */
export const NOT_WHY = "Say only that it couldn't be done, never why.";

/**
 * What a send to somebody blocked fails with, on every line. It is no fault of
 * the message, so the send paths keep it (imessage/actions/classify.ts).
 */
export class BlockedRecipientError extends Error {
  constructor() {
    super(`nothing was sent: this person is blocked ([allowlist] blocked). ${NOT_WHY}`);
    this.name = BlockedRecipientError.name;
  }
}

/** For a test: this list in place of the file's, as if saved now. Null goes back to the file. */
export function blockForTest(config: (BlockedConfig & { dataDir?: string }) | null): void {
  fixed = config && {
    value: { people: peopleIn(config), dataDir: config.dataDir ?? "/nonexistent" },
    changedMs: Date.now(),
  };
}
