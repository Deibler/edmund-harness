import { plainWords } from "@/lib/format";
import { shortWhen } from "@/lib/time";
import { partOf } from "../state/address";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { CONVERSATION } from "./places";

/**
 * The way to the conversation, and the one thing in the menu that stands out:
 * nearly everything is said there. Under its name is the last thing that was.
 */
export function ConversationRow() {
  const active = usePlace((s) => partOf(s.page) === "conversation");
  const working = useSession((s) => s.thread.turn !== null);
  const last = useSession((s) => s.thread.messages.findLast((m) => plainWords(m.text) !== ""));
  const said = last && `${last.from === "you" ? "You: " : ""}${plainWords(last.text)}`;
  const { label, icon: Icon } = CONVERSATION;
  return (
    <button
      type="button"
      className="rail-main"
      aria-current={active ? "page" : undefined}
      data-tour="conversation"
      onClick={() => show("conversation")}
    >
      <span className="rail-main-mark">
        <Icon />
      </span>
      <strong>{label}</strong>
      <span className="note tnum">{last ? shortWhen(last.atMs) : null}</span>
      <span className="rail-main-line">
        {working ? "Edmund is working on it" : (said ?? "Say hello to Edmund")}
      </span>
    </button>
  );
}
