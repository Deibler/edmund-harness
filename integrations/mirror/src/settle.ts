/**
 * "Keep that up", "go back", "that's all": the same three moves whether the
 * words were caught on this Mac or the model made the call. None needs an id.
 */
import type { Config } from "../../../src/config/config.ts";
import { screenReport } from "./screen.ts";
import { isAsked, staysWhenClosed } from "./states.ts";
import type { MirrorStore } from "./store.ts";

export type MirrorAsk = "keep_up" | "go_back" | "thats_all";
export type Settled = { said: string; revision: number | null; id?: string };

/** Asked things that are up or could be, newest first. */
export function askedThings(store: MirrorStore) {
  return store
    .listContent()
    .filter((c) => isAsked(c) && !c.protected && !c.manual?.hidden)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.revision - a.revision);
}

export async function settle(
  action: MirrorAsk,
  open: <T>(fn: (store: MirrorStore) => T) => T,
  config: Config,
): Promise<Settled> {
  // Its report of what is stored now: one from before a card just went up
  // would name the card under it.
  const revision = action === "thats_all" ? 0 : open((store) => store.revision);
  const looked = action === "thats_all" ? null : await screenReport(config, revision, 1_000);
  return open((store) => {
    const asked = askedThings(store);
    // The screen is right about what is up. Only when it cannot be asked does
    // the newest stored answer stand in for it.
    let showing = asked[0];
    if (looked?.ok) {
      const onGlass = new Set(
        looked.report.items
          .filter((i) => ["shown", "shrunk", "cut"].includes(i.status))
          .map((i) => i.id),
      );
      showing = asked.find((c) => onGlass.has(c.id));
    }
    const nothing = { said: "Nothing that was asked for is on the glass.", revision: null };

    if (action === "keep_up") {
      if (!showing) return nothing;
      const manual = { ...showing.manual, keep: true as const };
      const revision = store.setManual(showing.id, manual, "asked.keep");
      return { said: `${showing.id} stays until they say otherwise.`, revision, id: showing.id };
    }
    const going =
      action === "go_back"
        ? showing
          ? [showing]
          : []
        : asked.filter((c) => !c.manual?.keep && !staysWhenClosed(c, Date.now()));
    if (going.length === 0) return nothing;
    const gone = store.dismiss(
      going.map((c) => c.id),
      `asked.${action}`,
    );
    return { said: `GONE: ${gone.join(", ")}.`, revision: store.revision };
  });
}
