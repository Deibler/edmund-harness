import {
  BellIcon,
  BookmarkIcon,
  FilesIcon,
  HouseIcon,
  LayersIcon,
  type LucideIcon,
  MessageCircleIcon,
  NotebookTextIcon,
} from "lucide-react";
import type { Page } from "../state/address";

type PlaceOnMenu = { page: Page; label: string; icon: LucideIcon };

/** Where he is talked to. The conversation has a row of its own kind (ConversationRow.tsx). */
export const HOME: PlaceOnMenu = { page: "home", label: "Home", icon: HouseIcon };
export const CONVERSATION: PlaceOnMenu = {
  page: "conversation",
  label: "Conversation",
  icon: MessageCircleIcon,
};
export const TASKS: PlaceOnMenu = { page: "tasks", label: "Tasks", icon: LayersIcon };

/** What there is to look up, in the order the menu lists it. */
export const KEPT: PlaceOnMenu[] = [
  { page: "topics", label: "Topics", icon: BookmarkIcon },
  { page: "files", label: "Files", icon: FilesIcon },
  { page: "reminders", label: "Reminders", icon: BellIcon },
  { page: "memory", label: "What he remembers", icon: NotebookTextIcon },
];

const ALL = [HOME, CONVERSATION, TASKS, ...KEPT];
export const labelOf = (page: Page): string => ALL.find((p) => p.page === page)?.label ?? "";
