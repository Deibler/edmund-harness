/**
 * How the dinners have gone, from the journal. Reads only.
 *
 *   bun integrations/kitchen/scripts/dinner-readout.ts [account] [--days 14]
 *
 * Prints the counts (`src/readout.ts`) and then each night, newest first:
 * what was put forward and by whom, whether a text went, what was said back
 * and how the night ended.
 */

import { getAccount, listAccounts } from "../src/accounts.ts";
import { evenings, recorded } from "../src/evenings.ts";
import { nightOf } from "../src/journal.ts";
import { dinnerReadout, readoutLines } from "../src/readout.ts";
import { loadKitchenSettings } from "../src/settings.ts";

loadKitchenSettings();

const args = process.argv.slice(2);
const at = args.indexOf("--days");
const days = at >= 0 ? Number(args[at + 1]) || 14 : 14;
const only = args.find((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1));
const since = nightOf(new Date(Date.now() - days * 86_400_000));

for (const id of only ? [only] : listAccounts().map((a) => a.id)) {
  const acct = getAccount(id);
  if (!acct) continue;
  const nights = [...evenings(id, { acct }).values()].filter((e) => e.night >= since);
  const r = dinnerReadout(nights);
  console.log(`\n=== ${id}, the last ${days} days`);
  for (const line of readoutLines(r)) console.log(line);
  for (const ev of nights.reverse()) {
    const mine = ev.proposals.filter((p) => recorded(p));
    // Only what is on the journal, as the counts are.
    const ended = ev.outcome && recorded(ev.outcome) ? ev.outcome : null;
    if (!mine.length && !ev.answers.some((a) => recorded(a)) && !ended) continue;
    const put = mine.map(
      (p) =>
        `${p.dish.name} (${p.by === "edmund" ? "kitchen" : p.by === "formula" ? "fallback" : "a member"}${p.agreed ? ", agreed" : ""})`,
    );
    const said = ev.answers
      .filter((a) => recorded(a))
      .map((a) => `${a.verdict}: "${a.said.slice(0, 80)}"`);
    const end = ended
      ? ended.what === "cooked"
        ? `cooked ${ended.dish?.name ?? "it"}`
        : `${ended.what}${ended.dish?.name ? ` (${ended.dish.name})` : ""}`
      : "nobody said";
    console.log(
      `${ev.night}  ${put.join(" -> ") || "nothing put forward"} | texted ${ev.sent.length} | ${said.join("; ") || "no answer"} | ${end}`,
    );
  }
}
