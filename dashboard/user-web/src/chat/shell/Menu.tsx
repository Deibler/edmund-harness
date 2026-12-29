import { Button } from "@/components/ui/button";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { XIcon } from "lucide-react";
import { ui } from "../state/ui";
import { Rail } from "./Rail";

/** The menu on a phone: it slides over the page, and goes with a swipe back. */
export function Menu({ open }: { open: boolean }) {
  return (
    <Drawer open={open} onOpenChange={(menu) => ui.set({ menu })} swipeDirection="left">
      <DrawerContent className="menu">
        <DrawerTitle className="sr-only">Menu</DrawerTitle>
        <Rail
          end={
            <DrawerClose render={<Button variant="secondary" size="icon-lg" />} aria-label="Close">
              <XIcon />
            </DrawerClose>
          }
        />
      </DrawerContent>
    </Drawer>
  );
}
