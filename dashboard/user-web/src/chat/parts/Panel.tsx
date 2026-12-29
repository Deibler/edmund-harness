import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { useRoom } from "@/lib/room";
import { cn } from "@/lib/utils";
import { XIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";

/**
 * Something over the page: only what is asked for and gone again at once, like
 * the search. Anything there is to read has a page of its own. Where there is
 * room it is a window; on a phone it is a sheet that goes when it is swiped down.
 */
export function Panel({
  title,
  bar,
  className,
  onClose,
  onKeyDown,
  children,
}: {
  title: string;
  /** What stands at the top. The title is only read out. */
  bar: ReactNode;
  /** Its size and place where it is a window. */
  className?: string;
  /** Called when it is gone. */
  onClose: () => void;
  onKeyDown?: ComponentProps<"div">["onKeyDown"];
  children: ReactNode;
}) {
  const room = useRoom();
  const [open, setOpen] = useState(true);
  const over = {
    open,
    onOpenChange: setOpen,
    onOpenChangeComplete: (on: boolean) => on || onClose(),
  };
  if (room) {
    return (
      <Dialog {...over}>
        <DialogContent
          showCloseButton={false}
          className={cn("flex flex-col gap-0 overflow-hidden p-0", className)}
          onKeyDown={onKeyDown}
        >
          <header className="panel-bar">
            <DialogTitle className="sr-only">{title}</DialogTitle>
            {bar}
          </header>
          {children}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Drawer {...over}>
      <DrawerContent className="panel" onKeyDown={onKeyDown}>
        <header className="panel-bar">
          <DrawerTitle className="sr-only">{title}</DrawerTitle>
          {bar}
          <DrawerClose render={<Button variant="secondary" size="icon-lg" />} aria-label="Close">
            <XIcon />
          </DrawerClose>
        </header>
        {children}
      </DrawerContent>
    </Drawer>
  );
}
