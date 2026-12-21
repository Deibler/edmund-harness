import { resolve } from "node:path";
import { getString, parse } from "../../../cli/args.ts";
import { loadConfig } from "../../../src/config/config.ts";
import { type Operation, wrapped } from "../index.ts";
import { type Theme, themes } from "../src/render.ts";

const args = parse(Bun.argv.slice(2));
const [action, handle, y, folder, ...extra] = args.positional;
const help = `bun integrations/wrapped/scripts/wrapped.ts <action> <handle or session key> <year> <private directory>
  auto     write, illustrate, check and queue one chat --theme sky|grooves|paper --when reply|direct
  draft    gather context, generate, critique and preview using the configured model
  review   have the model check an edited story.json and rebuild
           --keep-artwork to recheck the existing scenes after a layout change
  preview  verify and render a hand-curated story.json locally
  queue    publish a reviewed edition and offer it to the selected chat
           --theme sky|grooves|paper --when reply|direct|now --approve <version from review.json>
  Add --resume to draft or auto to require a compatible saved study.
  Add --include-other to select a chat below the recommended activity thresholds.`;
if (args.flags.help || args.flags.h || !action) {
  console.log(help);
  process.exit(0);
}
try {
  if (!handle || !y || !/^\d{4}$/.test(y) || !folder || extra.length) throw new Error(help);
  const theme = getString(args, "theme") as Theme;
  const when = getString(args, "when");
  const approval = getString(args, "approve");
  let op: Operation;
  if (
    action === "queue" &&
    Object.hasOwn(themes, theme) &&
    (when === "reply" || when === "direct" || when === "now") &&
    approval
  )
    op = { action, theme, when, approval };
  else if (
    action === "auto" &&
    Object.hasOwn(themes, theme) &&
    (when === "reply" || when === "direct")
  )
    op = { action, theme, when };
  else if (action === "review") op = { action, keepArtwork: args.flags["keep-artwork"] === true };
  else if (action === "draft" || action === "preview") op = { action };
  else throw new Error(help);
  op.resume = args.flags.resume === true;
  op.includeOther = args.flags["include-other"] === true;
  const dir = resolve(folder);
  process.chdir(resolve(import.meta.dir, "../../.."));
  console.log(await wrapped(loadConfig(), handle, Number(y), dir, op));
} catch (err) {
  console.error(`Wrapped: ${err instanceof Error ? err.message : "Could not complete this run."}`);
  process.exitCode = 1;
}
