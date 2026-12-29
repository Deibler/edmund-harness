import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChevronsUpDownIcon, FootprintsIcon, LogOutIcon, SettingsIcon } from "lucide-react";
import { signOut } from "../state/actions";
import { useSession } from "../state/session";
import { show, ui } from "../state/ui";

const showAround = () => {
  show("home");
  ui.set({ tour: true });
};

/** Whose this is, and what they can do about it. */
export function Account() {
  const name = useSession((s) => s.name);
  return (
    <div className="shrink-0 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <DropdownMenu>
        <DropdownMenuTrigger className="rail-row h-11">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-ink text-xs font-semibold text-background">
            {name.charAt(0)}
          </span>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <ChevronsUpDownIcon className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" className="[&_[role=menuitem]]:h-9">
          <DropdownMenuItem onClick={showAround}>
            <FootprintsIcon /> Show me around
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => show("settings")}>
            <SettingsIcon /> Settings
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void signOut()}>
            <LogOutIcon /> Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
