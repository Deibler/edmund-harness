/**
 * The three tools a dinner is decided with: read the night, record the
 * dinner, and keep what the household has said.
 *
 * They sit beside the older tools (status, plan, schedule, accounts) and are
 * meant to replace them for dinner: one read where there were four, one write
 * where a plan was refused and reopened, and a place for a person's words
 * that something reads back.
 */

import { z } from "zod";
import type { ToolContext } from "../../../src/mcp/context.ts";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import { getAccount } from "../src/accounts.ts";
import { nameOf, tonightBrief } from "../src/brief.ts";
import { recordDinner } from "../src/dinner.ts";
import { TOPICS, isNight, nightOf } from "../src/journal.ts";
import {
  ASK_AGAIN_DAYS,
  markAsked,
  openQuestions,
  restsUntil,
  say,
  statements,
  withdraw,
} from "../src/said.ts";
import { FORMATS, PROTEINS } from "../src/variety.ts";
import { Acct, failure, rerender, text, withAccount } from "./shared.ts";

/** A person as a tool argument names them: a member's principal when the name is theirs. */
function personOf(
  ctx: ToolContext,
  account: string,
  name: string | null | undefined,
): string | null {
  const acct = getAccount(account);
  if (!acct) return name?.trim() || null;
  const want = name?.trim().toLowerCase();
  if (want) {
    const hit = Object.entries(acct.people ?? {}).find(([, n]) => n.toLowerCase() === want);
    return hit?.[0] ?? name!.trim();
  }
  // Nobody named: the person whose chat this is, when it is one person's.
  const here = ctx.sessionKey;
  return here && acct.members.includes(here) && !here.startsWith("imessage:group:") ? here : null;
}

const Night = z
  .string()
  .optional()
  .describe("The day the dinner is for, YYYY-MM-DD. Omit for today.");

const Dish = z.object({
  name: z.string().describe("The dish as you would say it to them."),
  recipe: z
    .string()
    .nullish()
    .describe(
      "Its recipe id, from kitchen_brief or kitchen_recipe_save, when it has a page. The page link is then added to the text for you.",
    ),
  protein: z.enum(PROTEINS).describe("Its main protein."),
  format: z.enum(FORMATS).describe("What it is on the plate."),
  style: z
    .string()
    .nullish()
    .describe('Cuisine or flavour family in a word or two: "cajun", "japanese".'),
  protein_g: z.number().nullish().describe("Your estimate of protein per serving, grams."),
  kcal: z.number().nullish().describe("Your estimate of calories per serving."),
});

export function dayTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "kitchen_brief",
      description:
        "Everything needed to decide or talk about one night's dinner, in one read. Call it " +
        "first whenever dinner is the subject (what should we have, the morning plan, a " +
        "change of mind), instead of several status and list calls. It gives: what they are " +
        "aiming for; what each of them has told you and when; what you still need to ask " +
        "them; tonight so far; the last two weeks of dinners with what was said back and " +
        "what was cooked; how varied those were by protein and format; what is in the house, " +
        "grouped by how sure the kitchen is; and their dinner recipes with when each was last " +
        "cooked or offered. Then record the choice with kitchen_dinner.",
      inputSchema: z.object({ account: Acct, night: Night }),
      handler: ({ account, night }) =>
        withAccount(ctx, account, (id) => {
          if (night && !isNight(night))
            return text(`night is a date, YYYY-MM-DD, not "${night}".`, true);
          const acct = getAccount(id)!;
          return text(tonightBrief(id, acct, night ? { night } : {}).text);
        }),
    },

    {
      name: "kitchen_dinner",
      description:
        "Record a night's dinner, in one call, whatever stage it is at. This is the record " +
        "the dinner text is sent from and the history kitchen_brief reads back, so every " +
        "dinner you put forward, every change of mind and every outcome goes here.\n" +
        '- action "suggest": you are putting a dish forward and they have not said yes. Give ' +
        "`text`, the one-line message they should get, and it is sent for you at the right " +
        "time: their usual time, or earlier when the dish has to be started before then. " +
        "Leave `text` out when you are telling them yourself in this conversation.\n" +
        '- action "agreed": they said yes, or asked for it. Nothing is texted; the ' +
        "ingredients are set aside as a plan.\n" +
        '- action "cooked": somebody said it was made. Omit `dish` for the dinner on record, ' +
        "or name what they made instead. The ingredients come off the shelves.\n" +
        '- action "off": no dinner from you that night. `what` says why: "out", "other" ' +
        '(they are cooking their own), "leftovers" or "none".\n' +
        "A new dish for a night replaces the one before it. When a person's words are why " +
        "(a no, a swap, a request), put them in `because`: that is how the next brief knows " +
        "what was turned down and why. Nothing is refused for a missing ingredient: the " +
        "answer says what the ledger lacks, what to ask about, what the choice does to the " +
        "run of dinners, and when the text will go.",
      inputSchema: z.object({
        account: Acct,
        night: Night,
        action: z.enum(["suggest", "agreed", "cooked", "off"]),
        dish: Dish.optional().describe("The dinner. Required for suggest and agreed."),
        also: z
          .array(
            z.object({
              name: z.string(),
              recipe: z.string().nullish(),
              protein: z.enum(PROTEINS),
              format: z.enum(FORMATS),
            }),
          )
          .max(2)
          .optional()
          .describe(
            "suggest: one or two other dinners offered beside it, each a different kind (another protein, another format). Name them in `text` too.",
          ),
        why: z.string().optional().describe("One line on why this dinner, tonight."),
        lead_minutes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Minutes from the cook's first step to the table, thawing, marinating and slow cooking included. Defaults to the recipe's own time. This is what moves the text earlier.",
          ),
        text: z
          .string()
          .optional()
          .describe(
            "suggest: the message to send them, one line, in your own voice. Say what it is, when to start it if that matters, and how it fits what they are aiming for.",
          ),
        send_at: z
          .string()
          .optional()
          .describe(
            'suggest: send the text at this 24-hour time ("12:30") instead of the worked-out one.',
          ),
        because: z
          .object({
            who: z.string().optional().describe("Their name. Omit for the person in this chat."),
            said: z.string().describe("What they said, in their words."),
          })
          .optional()
          .describe(
            "What a person said that led to this: a no, a swap, a request, a report that it was made.",
          ),
        what: z
          .enum(["other", "out", "leftovers", "none"])
          .optional()
          .describe("off: what they are doing for dinner instead."),
      }),
      handler: (a) =>
        withAccount(ctx, a.account, (id) => {
          try {
            if (a.night && !isNight(a.night)) {
              return text(`night is a date, YYYY-MM-DD, not "${a.night}".`, true);
            }
            const who = a.because ? personOf(ctx, id, a.because.who) : null;
            const res = recordDinner(id, {
              night: a.night ?? null,
              action: a.action,
              dish: a.dish ?? null,
              ...(a.also ? { also: a.also } : {}),
              why: a.why ?? null,
              lead_minutes: a.lead_minutes ?? null,
              text: a.text ?? null,
              send_at: a.send_at ?? null,
              because: a.because ? { who, said: a.because.said } : null,
              what: a.what ?? null,
              // A dinner somebody asked for is theirs; anything else is the assistant's pick.
              by: a.action === "agreed" && who ? who : "edmund",
              session: ctx.sessionKey ?? null,
            });
            if (res.isError) return text(res.text, true);
            const render = rerender(id);
            return text(render ? `${res.text}\n${render}` : res.text);
          } catch (e) {
            return failure(e);
          }
        }),
    },

    {
      name: "kitchen_household",
      description:
        "What this household has told the kitchen, and what it still needs to ask them. " +
        "Use it whenever one of them states a preference, a goal or a routine about food, " +
        "and whenever you ask them one of the open questions.\n" +
        '- action "show": every standing statement with who said it and when, and the open questions.\n' +
        '- action "say": record what a person said, in their words (`text`), under a topic. ' +
        '"goal" is what they are aiming for right now ("more protein, we started lifting"); ' +
        "it is asked about again after six weeks unless `until` says otherwise. " +
        '"eat_time" takes `value` like "18:45" and times the dinner text. "avoid_food" and ' +
        '"avoid_method" take `value` (the food; or slow cooker, pressure cooker, air fryer, ' +
        "grill, oven, stovetop, sheet pan) and stop it being suggested, or with `lift: true` " +
        'allow it again. "style" takes `value` such as "high-protein". "note" is anything ' +
        "else worth knowing when choosing their dinner.\n" +
        '- action "withdraw": take a statement back by its id.\n' +
        '- action "asked": you put an open question to them this turn. Give its `key` from ' +
        "kitchen_brief, so the other person's chat does not ask the same thing tomorrow.\n" +
        "Ask one question at a time, in the conversation, when it fits. Never record an " +
        "answer nobody gave.",
      inputSchema: z.object({
        account: Acct,
        action: z.enum(["show", "say", "withdraw", "asked"]).default("show"),
        topic: z.enum(TOPICS).optional().describe("say: what the statement is about."),
        text: z.string().optional().describe("say: their words, as near as the chat allows."),
        value: z.string().optional().describe("say: the time, food, method or style it names."),
        lift: z
          .boolean()
          .optional()
          .describe("say, for an avoid topic: they said this is fine again."),
        who: z.string().optional().describe("Their name. Omit for the person in this chat."),
        until: z
          .string()
          .optional()
          .describe("say: the day to stop relying on it, YYYY-MM-DD, for something true for now."),
        id: z.string().optional().describe("withdraw: the statement's id, shown in brackets."),
        key: z.string().optional().describe('asked: the question\'s key, e.g. "eat_time".'),
      }),
      handler: (a) =>
        withAccount(ctx, a.account, (id) => {
          try {
            const who = personOf(ctx, id, a.who);
            if (a.action === "say") {
              if (!a.topic || !a.text) return text("say needs topic and text (their words).", true);
              const done = say(id, {
                topic: a.topic,
                text: a.text,
                value: a.value ?? null,
                ...(a.lift ? { lift: true } : {}),
                who,
                until: a.until ?? null,
                session: ctx.sessionKey ?? null,
              });
              const render = rerender(id);
              return text(
                `Recorded [${done.entry.id}]: ${nameOf(getAccount(id)!, who) ?? "somebody"} said "${done.entry.text}". ${done.did[0]!.toUpperCase()}${done.did.slice(1)}.${
                  done.entry.until
                    ? ` It is relied on until ${done.entry.until}, then asked about again.`
                    : ""
                }${render ? `\n${render}` : ""}`,
              );
            }
            if (a.action === "withdraw") {
              if (!a.id)
                return text("withdraw needs id: the statement's id, shown in brackets.", true);
              const done = withdraw(id, a.id, { who });
              rerender(id);
              return text(
                `Withdrawn [${done.entry.id}]: "${done.entry.text}". ${done.did[0]!.toUpperCase()}${done.did.slice(1)}.`,
              );
            }
            const acct = getAccount(id)!;
            if (a.action === "asked") {
              const open = openQuestions(id, acct);
              const q = open.find((x) => x.key === a.key);
              if (!q) {
                return text(
                  `No open question "${a.key ?? ""}". Open: ${open.map((x) => x.key).join(", ") || "none"}.`,
                  true,
                );
              }
              markAsked(id, q.key, { who, session: ctx.sessionKey ?? null });
              return text(
                `Marked as asked ${nightOf(new Date())}: ${q.question} It rests for ${ASK_AGAIN_DAYS} days now: do not put it again before then unless they bring it up. When they answer: ${q.record}`,
              );
            }
            const standing = statements(id);
            const open = openQuestions(id, acct);
            return text(
              [
                "What they have said:",
                ...(standing.length
                  ? standing.map(
                      (s) =>
                        `- [${s.id}] ${s.topic}, ${nameOf(acct, s.who) ?? "somebody"}, ${s.ts.slice(0, 10)}: "${s.text}"${s.value ? ` (${s.lift ? "allows" : "sets"} ${s.value})` : ""}${s.until ? ` until ${s.until}` : ""}`,
                    )
                  : ["- Nothing on record yet."]),
                "",
                "Still to ask:",
                ...(open.length
                  ? open.map(
                      (q) =>
                        `- [${q.key}] ${q.question} ${q.why}${
                          q.asked.length
                            ? ` Last asked ${q.asked.at(-1)!.ts.slice(0, 10)}${restsUntil(q) ? `, no answer yet: resting until ${restsUntil(q)}` : ""}.`
                            : " Not asked yet."
                        }`,
                    )
                  : ["- Nothing."]),
              ].join("\n"),
            );
          } catch (e) {
            return failure(e);
          }
        }),
    },
  ];
}
