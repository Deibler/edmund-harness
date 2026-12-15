/**
 * The shopping list and what it costs: the list by reason, answers about
 * restocking, the Apple Notes copy, and store prices.
 */

import { z } from "zod";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { getAccount, updateAccount } from "../src/accounts.ts";
import { STORES, bestBasket, bestDeals, importPrices, loadPrices } from "../src/deals.ts";
import { clockOn } from "../src/evenings.ts";
import { HOUSEHOLD, KITCHEN, addToList, byPerson, removeFromList } from "../src/list.ts";
import { itemsNamed } from "../src/named.ts";
import { briefText, markNoteWritten, noteBehind, noteTitle, showNote } from "../src/notelist.ts";
import { markHandled } from "../src/requests.ts";
import { setDisposition, skip } from "../src/restock.ts";
import { priceMaxAgeDays } from "../src/settings.ts";
import {
  type Held,
  type HeldKind,
  type Line,
  PASSED_OVER_TRIPS,
  answerTarget,
  shopping,
  tripCount,
  writtenTarget,
} from "../src/shopping.ts";
import { fold, match, slug } from "../src/store.ts";
import { table } from "../src/util.ts";
import { Acct, isWaiting, rerender, text, withAccount } from "./shared.ts";

/** How many names of a long kept-off group the reply spells out. */
const HELD_NAMED = 8;

const HELD_TITLE: Record<HeldKind, string> = {
  lapsed: "Your own lines that lapsed",
  skip: "Not this trip",
  oneoff: "One-offs",
  unconfirmed: "Assumed out a while ago, never confirmed",
  old: "Ran out long ago, or three shops have passed them by",
  more: "Ideas left out of the tray",
};

/**
 * What is kept off, by reason. The reasons that are one sentence for the
 * whole group are counted and sampled; a lapsed line is named with its own
 * reason, because that is the one somebody asks about.
 */
export function heldText(held: Held[]): string {
  if (!held.length) return "";
  const out: string[] = [`Kept off deliberately (${held.length}):`];
  for (const kind of Object.keys(HELD_TITLE) as HeldKind[]) {
    const of = held.filter((h) => h.kind === kind);
    if (!of.length) continue;
    if (kind === "lapsed") {
      out.push(`  ${HELD_TITLE[kind]}: ${of.map((h) => `${h.name} (${h.why})`).join("; ")}`);
      continue;
    }
    const names = of.slice(0, HELD_NAMED).map((h) => h.name);
    const rest = of.length - names.length;
    out.push(
      `  ${HELD_TITLE[kind]} (${of.length}): ${names.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`,
    );
  }
  return out.join("\n");
}

/** Who wrote a line and how long it has waited, as one clause. */
function standing(l: Line): string {
  if (l.reason !== "asked") return "";
  const who =
    l.by === KITCHEN
      ? "your own line"
      : l.by === HOUSEHOLD
        ? "written on the note"
        : l.by
          ? `asked for by ${l.by}`
          : "no author on record";
  const days = l.days === null || l.days === undefined ? "" : `, ${l.days}d on the list`;
  const shops = l.passed ? `, ${l.passed} shop${l.passed === 1 ? "" : "s"} since` : "";
  return ` [${who}${days}${shops}]`;
}

export function shoppingTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "kitchen_shopping",
      description:
        "The shopping list, split by WHY each line is on it: gaps in a meal that was " +
        "planned, staples that ran out, and lines somebody wrote down. Also returns the " +
        "suggestion tray — things that ran out but have never been confirmed as worth " +
        "rebuying, which are deliberately NOT on the list. Use this rather than reading " +
        "stock yourself: 'what do we need' and 'what is out' are different questions and " +
        "answering the second one as if it were the first is what fills a list with noise. " +
        "Set `answer` to record a decision, `add` to put lines on the list yourself " +
        "(what a dish needs from a supermarket is your call, after kitchen_status: real " +
        "products, nothing the house already owns, staples assumed), `remove` to take a " +
        "written line off when somebody says it is not wanted. Every added line says who " +
        "wants it (`by`): a line a person asked for stays until it is bought or they say " +
        "otherwise; a line that is your own idea leaves by itself once its dinner night has " +
        "passed, after three shops that passed it by, or after three weeks. The household's shared " +
        "Apple Note is not written by any tool: bring it up to date on screen in Notes with " +
        "the computer tools, then set `noteWritten` with the `noteVersion` you worked from.",
      inputSchema: z.object({
        account: Acct,
        add: z
          .array(
            z.object({
              name: z.string().describe("What to look for on the shelf: 'panko breadcrumbs'."),
              amount: z.string().nullish().describe("As a shopper says it: '8 oz', 'one jar'."),
              cat: z
                .string()
                .nullish()
                .describe(
                  "produce|meat|seafood|dairy|frozen|bakery|pantry|condiment|spice|drink|snack|other",
                ),
              item: z
                .string()
                .nullish()
                .describe("Ledger slug when this restocks something the house has owned."),
              why: z.string().nullish().describe("Shown on the line: 'for chicken parm'."),
              by: z
                .string()
                .min(1)
                .describe(
                  `Who wants it. A person's name or principal when somebody asked (in a chat, a site tap, a line they wrote on the note; "${HOUSEHOLD}" when you cannot tell who). "${KITCHEN}" when nobody asked and it is your own idea.`,
                ),
              night: z
                .string()
                .nullish()
                .describe(
                  "YYYY-MM-DD, when the line is for one night's dinner. Your own line for a night leaves once that night has passed.",
                ),
            }),
          )
          .optional(),
        remove: z
          .array(
            z.object({
              line: z.string().describe("The written line, by its name as the list shows it."),
              why: z.string().describe("Why it is going, in their words when somebody said so."),
              by: z.string().nullish().describe("Who said so, when a person did."),
            }),
          )
          .optional()
          .describe(
            "Take written lines off: somebody said they do not want it, already have it, or changed their mind. Not for a run-out or a planned meal's gap, which nobody wrote: use `answer` for those.",
          ),
        key: z
          .string()
          .nullish()
          .describe(
            "The site tap this answers (its key from the wake-up or kitchen_requests), " +
              "so it is marked served.",
          ),
        answer: z
          .object({
            item: z
              .string()
              .describe(
                "The item the decision is about: its ledger slug, or its name as the list " +
                  "shows it. Refused, with nothing written, if it matches nothing.",
              ),
            as: z
              .enum(["always", "never", "skip"])
              .describe(
                "always = keep it stocked and list it whenever it runs out. " +
                  "never = a one-off, stop suggesting it. skip = not this trip only.",
              ),
          })
          .optional(),
        noteWritten: z
          .boolean()
          .optional()
          .describe(
            "Set once you have made the household's Apple Note match the list on screen and " +
              "checked it with a screenshot. Needs noteVersion. Records the lines you wrote as " +
              "yours, which is what stops the kitchen waking you to do it.",
          ),
        noteVersion: z
          .string()
          .optional()
          .describe(
            "With noteWritten: the version printed with the lines you worked from (in the " +
              "wake-up or a kitchen_shopping reply), so the kitchen records what you wrote, " +
              "not the list as it is by the time you finish.",
          ),
        noteTitle: z
          .string()
          .optional()
          .describe(
            "Name the Apple Note the list lives in, or adopt one that already exists by " +
              "title. Saved on the household; pass once. It is also how the screen tools know " +
              "which note is this household's.",
          ),
      }),
      handler: async ({
        account,
        add,
        remove,
        key,
        answer,
        noteWritten,
        noteVersion,
        noteTitle: wanted,
      }) =>
        withAccount(ctx, account, async (id) => {
          const said: string[] = [];
          if (key && !isWaiting(id, "addlist", key))
            return text(`No shopping request is waiting with key ${key}.`, true);
          // Resolved before any write, so an answer naming nothing changes nothing.
          const target = answer ? answerTarget(id, answer.item) : null;
          if (target && !target.ok) return text(`Nothing was recorded. ${target.why}`, true);
          type Removal = { line: string; why: string; by?: string | null };
          const going = ((remove ?? []) as Removal[]).map((r) => ({
            ...r,
            hit: writtenTarget(id, r.line),
          }));
          const unknown = going.find((g) => !g.hit.ok);
          if (unknown && !unknown.hit.ok) {
            return text(`Nothing was changed. ${unknown.hit.why}`, true);
          }
          type Adding = {
            name: string;
            amount?: string | null;
            cat?: string | null;
            item?: string | null;
            why?: string | null;
            by: string;
            night?: string | null;
          };
          const adding = (add ?? []) as Adding[];
          const badNight = adding.find((b) => b.night && !clockOn(b.night, "12:00"));
          if (badNight) {
            return text(
              `Nothing was changed. night is a date, YYYY-MM-DD, not "${badNight.night}".`,
              true,
            );
          }
          if (going.length) {
            for (const g of going) {
              if (!g.hit.ok) continue;
              removeFromList(id, [g.hit.entry.key], { by: g.by ?? null, why: g.why });
            }
            said.push(
              `Taken off: ${going.map((g) => (g.hit.ok ? g.hit.entry.name : g.line)).join(", ")}.`,
            );
          }
          if (adding.length) {
            const stock = fold(id);
            // A line in a shopper's words is tied to the item the house knows
            // it as, so the receipt that brings it home takes it off.
            const itemOf = (b: Adding): string | null => {
              if (b.item) return b.item;
              const hits = itemsNamed(b.name, stock);
              return hits.length === 1 ? hits[0]!.id : null;
            };
            const { added, merged, back } = addToList(
              id,
              adding.map((b) => ({
                name: b.name,
                amount: b.amount ?? null,
                cat: b.cat ?? null,
                item: itemOf(b),
                why: b.why ?? null,
                by: b.by,
                night: b.night ?? null,
              })),
            );
            said.push(
              `On the list: ${added.map((a) => a.name).join(", ") || "nothing new"}${
                merged.length ? ` (${merged.length} already there, renewed)` : ""
              }.`,
            );
            const own = added.filter((a) => !byPerson(a.by));
            if (own.length) {
              const one = own.length === 1;
              said.push(
                `Your own line${one ? "" : "s"} (${own.map((a) => a.name).join(", ")}) leave${one ? "s" : ""} by ${one ? "itself" : "themselves"}: ${own.some((a) => a.night) ? "after the dinner night, " : ""}after ${PASSED_OVER_TRIPS} shops that pass ${one ? "it" : "them"} by, or three weeks.`,
              );
            }
            const here = added.flatMap((a) => {
              const it = a.item ? stock[a.item] : undefined;
              return it && !it.gone && it.level !== "low" ? [it.name] : [];
            });
            if (here.length) {
              said.push(
                `The ledger says the house has ${here.join(", ")}. Added as asked; take a line off with remove if that was not meant.`,
              );
            }
            for (const r of back) {
              said.push(
                `${r.name} was taken off this list on ${r.at.slice(0, 10)}${r.by ? ` by ${r.by}` : ""}${r.why ? `: "${r.why}"` : ""}. It is back on now; say so if that was not what they meant.`,
              );
            }
          }
          if (going.length || adding.length) {
            const render = rerender(id);
            if (render) said.push(render);
          }
          if (key) {
            markHandled(id, [key]);
            said.push("Marked that site tap served.");
          }
          if (wanted?.trim()) {
            updateAccount(id, { note_list: wanted.trim() });
            said.push(`This household's note is now the one called "${wanted.trim()}".`);
          }
          if (answer && target?.ok) {
            if (answer.as === "skip") skip(id, [target.id], tripCount(id));
            else setDisposition(id, [target.id], answer.as, "asked in chat");
            said.push(
              `Recorded: ${target.name} (${target.id}) is ${
                answer.as === "always"
                  ? "kept stocked from now on"
                  : answer.as === "never"
                    ? "a one-off and will not be suggested again"
                    : "off this trip's list"
              }.`,
            );
          }
          // Without a version the kitchen cannot know which lines were written,
          // so nothing is recorded: the note stays behind and a wake follows.
          const written = noteWritten && noteVersion ? markNoteWritten(id, noteVersion) : null;
          if (noteWritten && !written?.ok) {
            said.push(
              `Nothing recorded for the note: ${written && !written.ok ? written.why : "noteWritten needs the noteVersion you worked from"}. If "${noteTitle(id)}" now reads exactly as below, call again with noteWritten:true and this version; otherwise bring it up to date first.\n${briefText(showNote(id))}`,
            );
          } else {
            if (written?.ok)
              said.push(
                `Recorded: "${noteTitle(id)}" matches version ${written.version}${written.current ? ", the list as it stands" : ""}.`,
              );
            if (noteBehind(id))
              said.push(
                `The shared note "${noteTitle(id)}" is behind the list${written?.ok ? " again: it changed while you worked" : ""}. Bring it up to date on screen (Notes, only the lines that differ, ticks left alone), then call again with noteWritten:true and the version below. Left alone, you are woken to do it once the list settles.\n${briefText(showNote(id))}`,
              );
          }

          const s = shopping(id);
          const lines = s.groups.length
            ? s.groups
                .map((g) =>
                  [
                    `${g.title}:`,
                    ...g.lines.map(
                      (l) =>
                        `  ${l.name}${l.amount ? ` (${l.amount})` : ""} — ${l.why}${
                          l.bought !== null && l.bought !== undefined && l.bought <= 2
                            ? `, but bought ${l.bought === 0 ? "today" : `${l.bought}d ago`}`
                            : ""
                        }${standing(l)}`,
                    ),
                  ].join("\n"),
                )
                .join("\n\n")
            : "The list is empty. Nothing is out and nothing is planned.";
          const tray = s.suggestions.length
            ? `\n\nNot on the list, never asked about:\n${s.suggestions
                .map(
                  (x) =>
                    `  ${x.name} — ${x.why}${x.unlocks.length ? ` (${x.unlocks.slice(0, 3).join(", ")})` : ""}`,
                )
                .join(
                  "\n",
                )}\nAsk before adding any of these. Record the answer with \`answer\` so it is never asked twice.`
            : "";
          const ask = s.stale.length
            ? `\n\nOn the list while ${PASSED_OVER_TRIPS} or more shops passed them by (${s.stale.length}): ${s.stale.map((l) => l.name).join(", ")}.\nA line a person asked for stays until they say otherwise, and a line with no author on record was written before authors were kept (many of those were yours, for dinners long past). Only the household can say which are still wanted. The next time shopping comes up, ask once, in one message, and take off what they say no to with \`remove\`.`
            : "";
          const kept = s.held.length ? `\n\n${heldText(s.held)}` : "";
          return text([said.join("\n"), lines + ask + tray + kept].filter(Boolean).join("\n\n"));
        }),
    },

    {
      name: "kitchen_deals",
      description:
        "The shopping list, built automatically from what ran out or went low, priced " +
        "against imported Aldi/Giant/Walmart/Target data. Reports the age of every price " +
        "— a grocery price nobody refreshed is not a deal. If prices are missing or stale, " +
        "go fetch current ones with the browser and load them via kitchen_prices_import.",
      inputSchema: z.object({
        account: Acct,
        extra: z.array(z.string()).optional().describe("Items to price beyond what is flagged."),
        maxAgeDays: z.number().optional(),
      }),
      handler: ({ account, extra, maxAgeDays }) =>
        withAccount(ctx, account, (id) => {
          const acct = getAccount(id)!;
          const items = fold(id);
          // Priced against the real list, not a second derivation that could disagree.
          const wanted = shopping(id)
            .lines.filter((l) => l.item)
            .map((l) => ({ id: l.item!, name: l.name }));
          for (const e of extra ?? []) {
            const hit = match(e, items).exact[0];
            wanted.push({ id: hit?.id ?? slug(e), name: hit?.name ?? e });
          }
          if (!wanted.length)
            return text("Nothing is flagged out or low, and no extras were passed.");
          const maxAge = maxAgeDays ?? priceMaxAgeDays();
          const { deals, staleness } = bestDeals(wanted, {
            preferred: acct.stores,
            maxAgeDays: maxAge,
          });
          const priced = deals.filter((d) => d.best);
          const lines = [
            table(
              deals.map((d) => [
                d.name,
                d.best ? `$${d.best.price.toFixed(2)}${d.best.sale ? " SALE" : ""}` : "-",
                d.best ? d.best.store : (d.note ?? "no price"),
                d.saves ? `saves $${d.saves.toFixed(2)}` : "",
                d.ageDays === null ? "" : `${d.ageDays}d old`,
              ]),
              ["need", "best", "store", "vs worst", "price age"],
            ),
          ];
          if (!priced.length) {
            lines.push(
              "",
              `No usable prices on file${staleness.rows ? ` (${staleness.rows} rows, all older than ${maxAge}d)` : ""}.`,
              `Pull current prices for these from aldi.us, giantfoodstores.com, walmart.com and target.com,`,
              `then load them with kitchen_prices_import. Do NOT quote a price you did not just fetch.`,
            );
          } else {
            const baskets = bestBasket(wanted, maxAge);
            lines.push(
              "",
              "One-trip comparison (people do not drive to four stores):",
              table(
                baskets.map((b) => [
                  b.store,
                  `${b.covers}/${wanted.length}`,
                  `$${b.total.toFixed(2)}`,
                  b.missing.slice(0, 3).join(", "),
                ]),
                ["store", "covers", "basket", "still need"],
              ),
            );
          }
          return text(lines.join("\n"));
        }),
    },

    {
      name: "kitchen_prices_import",
      description:
        "Load store prices you have just fetched. Acquisition is deliberately yours — a " +
        "scraper in here would silently go empty when a retailer changes their markup, " +
        "and a stale price shown as current is worse than no price. Only import what you " +
        "actually just read off a page; never estimate.",
      inputSchema: z.object({
        rows: z
          .array(
            z.object({
              item: z.string().describe("Ledger item name it prices, e.g. 'cream cheese'."),
              store: z.enum(STORES),
              price: z.number().positive(),
              size: z
                .string()
                .optional()
                .describe("e.g. '8 oz', 'dozen' — enables fair unit compare."),
              sale: z.boolean().optional(),
              saleEnds: z.string().optional().describe("YYYY-MM-DD"),
              source: z.string().optional().describe("URL or 'weekly circular'."),
            }),
          )
          .min(1),
      }),
      handler: ({ rows }) => {
        const r = importPrices(rows);
        const book = loadPrices();
        return text(
          `Imported ${r.added} new and refreshed ${r.replaced} price(s) for ` +
            `${r.stores.join(", ")}. Price book now holds ${book.rows.length} rows.`,
        );
      },
    },
  ];
}
