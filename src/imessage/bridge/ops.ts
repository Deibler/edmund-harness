import type { ImcoreBridge } from "imcore-bridge";

import { BlockedRecipientError, isBlocked } from "../../sessions/blocked.ts";
import { healMessagingRegistry } from "./host.ts";
import type { BridgeOp, OpArgs, OpResult } from "./protocol.ts";

/**
 * Every operation the harness performs on Messages, in one place.
 *
 * This is the only file that names imcore-bridge methods. The daemon runs these
 * against its own bridge; a subprocess reaches the same functions over the
 * control socket. Keeping them together is what makes those two paths provably
 * the same behaviour rather than two copies to keep in step.
 *
 * Handlers do no error handling of their own. imcore-bridge raises typed errors
 * — unsupported feature, RPC timeout, chat not found — and swallowing any of
 * them here would turn a visible failure into a silent one.
 */
type Handlers = {
  [K in BridgeOp]: (bridge: ImcoreBridge, args: OpArgs<K>) => Promise<OpResult<K>>;
};

const handlers: Handlers = {
  send: (bridge, args) => bridge.send(args),
  sendStatus: (bridge, args) => bridge.sendStatus(args.guid),
  typing: (bridge, args) => bridge.setTyping(args),
  tapback: (bridge, args) => bridge.tapback(args),
  edit: (bridge, args) => bridge.edit(args),
  retract: (bridge, args) => bridge.retract(args),
  deleteMessages: (bridge, args) => bridge.deleteMessages(args),
  deleteChat: (bridge, args) => bridge.deleteChat(args.chat),
  markRead: (bridge, args) => bridge.markRead(args.chat),
  notifyAnyway: (bridge, args) => bridge.notifyAnyway(args.chat, args.message),
  groupRename: (bridge, args) => bridge.group.rename(args.chat, args.name),
  groupAddMembers: (bridge, args) => bridge.group.addMembers(args.chat, args.members),
  groupRemoveMembers: (bridge, args) => bridge.group.removeMembers(args.chat, args.members),
  groupLeave: (bridge, args) => bridge.group.leave(args.chat),
  groupPhoto: (bridge, args) => bridge.setGroupPhoto(args.chat, args.file),
  createChat: (bridge, args) => bridge.createChat(args.handles, args.name),
  account: (bridge) => bridge.account(),
  status: (bridge) => bridge.status(),
  whois: (bridge, args) => bridge.whois(args.handle),
  resolveChat: (bridge, args) => bridge.resolveChat(args.chat),
  // Not a bridge method: the heal belongs to the supervisor, and only the
  // daemon has one. Serving it here is what lets a subprocess reach it over
  // the control socket through the same vocabulary as everything else.
  healRegistry: async (_bridge, args) => ({ outcome: await healMessagingRegistry(args.reason) }),
};

/** Whether a name off the wire is an operation we serve. */
export function isBridgeOp(name: unknown): name is BridgeOp {
  return typeof name === "string" && Object.hasOwn(handlers, name);
}

/** Operations that name a chat and do nothing anybody in it could see. */
const UNSEEN: ReadonlySet<BridgeOp> = new Set(["resolveChat", "deleteChat"]);

/** Who would see an operation: the person whose chat it is in, and whoever it brings into one. */
function reachedBy(op: BridgeOp, args: unknown): string[] {
  if (UNSEEN.has(op)) return [];
  const named = (args ?? {}) as { chat?: string; handles?: string[]; members?: string[] };
  // Taking somebody out of a group is no way of reaching them.
  const joining = op === "groupRemoveMembers" ? [] : (named.members ?? []);
  return [...(named.chat ? [named.chat] : []), ...(named.handles ?? []), ...joining];
}

/**
 * Runs an operation against a bridge this process owns. Both ways to Messages
 * end here, the daemon's own and the control socket's, so this is where
 * nothing reaches somebody who is blocked: no text, typing bubble or tapback.
 */
export function runOp<K extends BridgeOp>(
  bridge: ImcoreBridge,
  op: K,
  args: OpArgs<K>,
): Promise<OpResult<K>> {
  if (reachedBy(op, args).some(isBlocked)) return Promise.reject(new BlockedRecipientError());
  return handlers[op](bridge, args);
}
