import type { ChatFile, LibraryItem } from "@api/chat/types";
import {
  FileIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  type LucideIcon,
  MusicIcon,
  PresentationIcon,
  VideoIcon,
} from "lucide-react";
import { session } from "../state/session";
import { show } from "../state/ui";
import { keyOf, wordFor } from "./kind";

/** What the page needs to know about a file from its name and its address. */

const and = (url: string, query: string) => `${url}${url.includes("?") ? "&" : "?"}${query}`;
const isLocal = (url: string) => url.startsWith("blob:");

/** The server's smaller copy. One still being sent is shown from this browser. */
export const sized = (url: string, size: "small" | "large") =>
  isLocal(url) ? url : and(url, `size=${size}`);
export const downloadUrl = (url: string) => (isLocal(url) ? url : and(url, "download=1"));
export const cellsPath = (url: string) => and(url, "cells=1");

const ICONS: Record<string, LucideIcon> = {
  Excel: FileSpreadsheetIcon,
  Table: FileSpreadsheetIcon,
  Word: FileTextIcon,
  PowerPoint: PresentationIcon,
  PDF: FileTextIcon,
  Document: FileTextIcon,
  Text: FileTextIcon,
  "Web page": GlobeIcon,
  Picture: ImageIcon,
  Video: VideoIcon,
  Sound: MusicIcon,
};

export function describe(
  name: string,
  kind: LibraryItem["kind"],
): { word: string; icon: LucideIcon } {
  const word = wordFor(name, kind);
  return { word, icon: ICONS[word] ?? FileIcon };
}

/** The files looked at on this visit: one just sent is not yet in the library. */
const seen = new Map<string, ChatFile>();
export const seenFile = (key: string) => seen.get(key);
session.subscribe(() => session.get().phase === "signed-out" && seen.clear());

export function view(file: ChatFile): void {
  if (!file.url) return;
  const key = keyOf(file.url);
  seen.set(key, file);
  show("file", key);
}

export const asFile = (i: LibraryItem): ChatFile => ({
  name: i.name,
  kind: i.kind === "page" ? "file" : i.kind,
  mime: "",
  bytes: i.bytes,
  url: i.url,
});
