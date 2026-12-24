import type { ChatMessage } from "@api/chat/types";
import { useEffect, useMemo, useRef } from "react";
import { Loaded } from "../parts/Loaded";
import { rowsOf } from "../state/layout";
import { MessageRow } from "./MessageRow";

/** A found message, or the one nearest to a moment, with what was said around it. */
export default function MomentPage({ atMs }: { atMs: number }) {
  return (
    <Loaded<{ messages: ChatMessage[] }> from={`/messages?around=${atMs}`}>
      {({ messages }) => <Moment messages={messages} atMs={atMs} />}
    </Loaded>
  );
}

function Moment({ messages, atMs }: { messages: ChatMessage[]; atMs: number }) {
  const found = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => rowsOf(messages), [messages]);
  const nearest = useMemo(() => {
    const away = (m: ChatMessage) => Math.abs(m.atMs - atMs);
    return messages.reduce<ChatMessage | null>((a, b) => (a && away(a) <= away(b) ? a : b), null);
  }, [messages, atMs]);
  useEffect(() => found.current?.scrollIntoView({ block: "center" }), []);
  return (
    <div data-words="">
      {rows.map((row) => {
        const isFound = row.message.id === nearest?.id;
        return (
          <div
            key={row.message.id}
            ref={isFound ? found : undefined}
            className={isFound ? "found" : undefined}
          >
            <MessageRow row={row} />
          </div>
        );
      })}
    </div>
  );
}
