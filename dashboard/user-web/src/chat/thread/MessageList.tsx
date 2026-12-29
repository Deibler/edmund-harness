import { type ReactNode, useMemo } from "react";
import type { Row } from "../state/layout";
import { MessageRow } from "./MessageRow";
import { ThreadView } from "./ThreadView";

/** The messages of a conversation, one under another. */
export function MessageList({
  rows,
  before,
  after,
  busy,
  came,
}: { rows: Row[]; before?: ReactNode; after?: ReactNode; busy: boolean; came?: number }) {
  const items = useMemo(
    () =>
      rows.map((row) => ({
        key: row.message.clientId ?? row.message.id,
        id: row.message.id,
        pending: row.pending !== undefined,
        row,
      })),
    [rows],
  );
  return (
    <ThreadView items={items} busy={busy} came={came} before={before} after={after}>
      {({ row }) => <MessageRow row={row} />}
    </ThreadView>
  );
}
