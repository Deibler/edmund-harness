import type { ConnectionStore } from "../../../src/connections/store.ts";
import { b64urlDecode } from "../../../src/portal/token.ts";
import type { PageOwner } from "../../../src/sessions/blocked.ts";

/**
 * Whose a page of the public surface is, by its address: a portal, or a
 * sign-in to a server somebody is connecting. Nobody's for the rest (the
 * dashboard behind its PIN, Stripe's webhook, the pages' own scripts).
 */
export function pageOwner(connections: Pick<ConnectionStore, "get" | "flowOwner">) {
  return ({ pathname, searchParams }: URL): PageOwner => {
    const [, kind, id = ""] = pathname.split("/");
    if (kind === "u") return b64urlDecode(id);
    if (kind !== "connect") return null;
    return id === "callback"
      ? connections.flowOwner(searchParams.get("state") ?? "")
      : connections.get(id)?.sessionKey;
  };
}
