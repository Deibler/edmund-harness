/**
 * The written shopping list: lines somebody (or the model) added on purpose.
 *
 * The derived list can only contain things the house used to have; this layer
 * holds everything else ("breadcrumbs for Thursday's chicken parm"). It lives
 * outside the event log because wanting to buy something is not something that
 * happened to food. Nothing here changes stock; a receipt does that.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountDir } from "./accounts.ts";
import { nowIso, slug } from "./store.ts";

/**
 * Who a line is by when it was the kitchen's own idea (a dish's missing
 * ingredient, something it noticed had run out). Nobody asked for such a
 * line, so it leaves on its own; see `lapsed` in shopping.ts.
 */
export const KITCHEN = "edmund";

/** Who a line is by when somebody wrote it on the shared note and did not sign it. */
export const HOUSEHOLD = "household";

export type ListEntry = {
  /** Stable handle for ticking and removal. Slug of the name. */
  key: string;
  /** What to look for on the shelf, in a shopper's words. */
  name: string;
  /** How much to buy, as prose: "1 lb", "a bunch", "2 cans". Optional. */
  amount?: string | null;
  /** Ledger slug when this maps to something the kitchen already tracks. */
  item?: string | null;
  /** Which dish put it here, so a line is defensible three days later. */
  why?: string | null;
  /** Aisle-ish grouping, reusing ledger categories so the list sorts sanely. */
  cat?: string | null;
  added: string;
  /**
   * Who wants it: a member's principal or name, HOUSEHOLD, or KITCHEN. Null on
   * lines written before authors were kept, which are treated as a person's.
   */
  by?: string | null;
  /** The dinner night (YYYY-MM-DD) a line is for, when it is for one night's dinner. */
  night?: string | null;
  /** When it was last asked for again. Its age counts from here. */
  renewed?: string | null;
};

/** A line somebody took off, and why, so the same thing is not written straight back. */
export type Removed = {
  key: string;
  name: string;
  at: string;
  by: string | null;
  why: string | null;
};

/** Removals kept. Enough to answer "why is that not on the list" for a few weeks of shops. */
const REMOVED_KEPT = 60;

export type List = { version: 1; entries: ListEntry[]; removed: Removed[] };

export function listPath(account: string): string {
  return join(accountDir(), account, "list.json");
}

export function readList(account: string): List {
  const p = listPath(account);
  if (!existsSync(p)) return { version: 1, entries: [], removed: [] };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<List>;
    return {
      version: 1,
      entries: Array.isArray(raw.entries) ? raw.entries : [],
      removed: Array.isArray(raw.removed) ? raw.removed : [],
    };
  } catch {
    // A corrupt file loses the written lines only; the derived list still works.
    return { version: 1, entries: [], removed: [] };
  }
}

function writeList(account: string, l: List): void {
  const p = listPath(account);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(l, null, 2));
}

/** Whether a line's author is a person (or unknown, which is kept as one) and not the kitchen. */
export const byPerson = (by: string | null | undefined): boolean => by !== KITCHEN;

/**
 * Add lines, merging on the key: two dishes wanting cream is one line with two
 * reasons. Asking again for a line already there renews it, and a person
 * asking for a line the kitchen wrote makes it theirs. Returns the new
 * entries, the names that were merged, and the last removal of anything now
 * written back, so whoever adds it can see it was taken off.
 */
export function addToList(
  account: string,
  entries: Array<Omit<ListEntry, "key" | "added"> & { key?: string; added?: string }>,
): { added: ListEntry[]; merged: string[]; back: Removed[] } {
  const l = readList(account);
  const byKey = new Map(l.entries.map((e) => [e.key, e]));
  const added: ListEntry[] = [];
  const merged: string[] = [];
  const back: Removed[] = [];

  for (const raw of entries) {
    const key = raw.key ?? slug(raw.item ?? raw.name);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      // Only widen: never overwrite an amount already written down.
      if (raw.why && !(existing.why ?? "").includes(raw.why)) {
        existing.why = [existing.why, raw.why].filter(Boolean).join("; ");
      }
      if (!existing.amount && raw.amount) existing.amount = raw.amount;
      if (!existing.item && raw.item) existing.item = raw.item;
      existing.renewed = raw.added ?? nowIso();
      // Wanted for a later night as well, or wanted whatever the night.
      existing.night =
        existing.night && raw.night
          ? existing.night > raw.night
            ? existing.night
            : raw.night
          : null;
      if (existing.by === KITCHEN && raw.by && byPerson(raw.by)) existing.by = raw.by;
      merged.push(existing.name);
      continue;
    }
    const e: ListEntry = {
      key,
      name: raw.name,
      amount: raw.amount ?? null,
      item: raw.item ?? null,
      why: raw.why ?? null,
      cat: raw.cat ?? null,
      added: raw.added ?? nowIso(),
      by: raw.by ?? null,
      ...(raw.night ? { night: raw.night } : {}),
    };
    byKey.set(key, e);
    l.entries.push(e);
    added.push(e);
    const was = l.removed.filter((r) => r.key === key).at(-1);
    if (was) back.push(was);
  }

  writeList(account, l);
  return { added, merged, back };
}

/**
 * Overwrite how much of a written line to buy: a person's correction, unlike
 * `addToList`, which never changes an existing amount. False when no such line.
 */
export function setAmount(account: string, key: string, amount: string | null): boolean {
  const l = readList(account);
  const e = l.entries.find((x) => x.key === key || x.item === key);
  if (!e) return false;
  e.amount = amount?.trim() ? amount.trim() : null;
  writeList(account, l);
  return true;
}

/**
 * Take lines off. With `said`, each one is remembered as taken off by
 * somebody's word; a line that left because it was bought needs no memory,
 * the receipt is on the ledger.
 */
export function removeFromList(
  account: string,
  keys: string[],
  said?: { by?: string | null; why?: string | null; at?: string },
): number {
  const l = readList(account);
  const drop = new Set(keys);
  const gone = l.entries.filter((e) => drop.has(e.key) || drop.has(e.item ?? ""));
  if (!gone.length) return 0;
  l.entries = l.entries.filter((e) => !gone.includes(e));
  if (said) {
    const at = said.at ?? nowIso();
    l.removed = [
      ...l.removed,
      ...gone.map((e) => ({
        key: e.key,
        name: e.name,
        at,
        by: said.by ?? null,
        why: said.why ?? null,
      })),
    ].slice(-REMOVED_KEPT);
  }
  writeList(account, l);
  return gone.length;
}
