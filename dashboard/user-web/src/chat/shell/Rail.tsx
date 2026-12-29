import { Wordmark } from "@/components/Wordmark";
import { SearchIcon } from "lucide-react";
import type { ReactNode } from "react";
import { scopeOf, searchWords } from "../search/scopes";
import { SHORTCUT } from "../search/shortcut";
import { partOf } from "../state/address";
import { usePlace } from "../state/place";
import { isWorking, useSession } from "../state/session";
import { show, ui } from "../state/ui";
import { Account } from "./Account";
import { ConversationRow } from "./ConversationRow";
import { PickUp } from "./PickUp";
import { RailRow } from "./RailRow";
import { TasksBranch } from "./TasksBranch";
import { HOME, KEPT } from "./places";

/** The way around: first where he is talked to, then what there is to look up. */
export function Rail({ end }: { end?: ReactNode }) {
  const part = usePlace((s) => partOf(s.page));
  const working = useSession(isWorking);
  const waiting = useSession((s) => s.topics.items.filter((t) => t.state === "waiting").length);
  const row = ({ page, label, icon: Icon }: typeof HOME) => (
    <RailRow
      key={page}
      icon={<Icon />}
      active={part === page}
      tour={page}
      note={page === "topics" && waiting > 0 ? <span className="count">{waiting}</span> : null}
      onClick={() => show(page)}
    >
      {label}
    </RailRow>
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-16 shrink-0 items-center justify-between pr-3 pl-5">
        <Wordmark working={working} />
        {end}
      </div>
      <div className="px-3 pb-3">
        <button type="button" onClick={() => ui.set({ search: true })} className="rail-search">
          <SearchIcon />
          <span className="min-w-0 flex-1 truncate">{searchWords(scopeOf(part))}</span>
          <kbd className="pointer-coarse:hidden">{SHORTCUT}</kbd>
        </button>
      </div>
      <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-4">
        {row(HOME)}
        <ConversationRow />
        <TasksBranch />
        <h2 className="rail-title">Kept for you</h2>
        {KEPT.map(row)}
        <PickUp />
      </nav>
      <Account />
    </div>
  );
}
