import type { Topic } from "@api/chat/types";
import { CornerDownRightIcon } from "lucide-react";
import { write } from "../state/draft";

/** Write to Edmund about a topic, from wherever they are. */
export const goOn = ({ id, title }: Topic): void => write({ about: { kind: "topic", id, title } });

/** Put what they might say to go on into the field, to be changed or sent. It is never sent by itself. */
export const sayNext = (t: Topic): void =>
  write({ about: { kind: "topic", id: t.id, title: t.title }, text: t.next ?? "" });

export function SayNext({ topic: t }: { topic: Topic }) {
  if (!t.next || t.state === "finished") return null;
  return (
    <button type="button" className="say-next" onClick={() => sayNext(t)}>
      <CornerDownRightIcon />
      {t.next}
    </button>
  );
}
