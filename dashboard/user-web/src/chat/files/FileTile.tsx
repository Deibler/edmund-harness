import { fmtBytes } from "@/lib/format";
import { shortWhen } from "@/lib/time";
import type { LibraryItem } from "@api/chat/types";
import { type ReactNode, useState } from "react";
import { DownloadButton } from "./DownloadButton";
import { FilePeek, canPeek } from "./FilePeek";
import { asFile, describe, sized, view } from "./file";
import { extensionOf } from "./kind";

/** A file as a picture of itself, or of what it is, with a way to keep it. */
export function FileTile({ item: i }: { item: LibraryItem }) {
  const { word } = describe(i.name, i.kind);
  const about = [word, i.bytes ? fmtBytes(i.bytes) : "", shortWhen(i.atMs)];
  return (
    <div className="file-tile">
      <FileOpener item={i} className="file-face">
        <FileFace item={i} large />
      </FileOpener>
      <div className="flex items-center gap-1 py-2 pr-2 pl-3.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{i.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {about.filter(Boolean).join(" · ")}
          </p>
        </div>
        {i.kind === "page" ? null : <DownloadButton file={i} className="max-md:hidden" />}
      </div>
    </div>
  );
}

/** Opens a file over the page. A page Edmund made opens in its own tab. */
export function FileOpener({
  item: i,
  className,
  children,
}: { item: LibraryItem; className: string; children: ReactNode }) {
  return i.kind === "page" ? (
    <a href={i.url} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
    </a>
  ) : (
    <button
      type="button"
      aria-label={`Open ${i.name}`}
      className={className}
      onClick={() => view(asFile(i))}
    >
      {children}
    </button>
  );
}

/** What stands for a file: its picture, its first lines where there is room, or the sign of its kind. */
export function FileFace({ item: i, large }: { item: LibraryItem; large?: boolean }) {
  const { icon: Icon } = describe(i.name, i.kind);
  const [state, setState] = useState<"coming" | "here" | "failed">("coming");
  const pictured = i.kind === "image" || extensionOf(i.name) === "PDF";
  const sign = <Icon aria-hidden="true" />;
  if (large && canPeek(i.name)) return <FilePeek file={i} fallback={sign} />;
  if (!pictured || state === "failed") return sign;
  return (
    <>
      {state === "coming" ? sign : null}
      <img
        src={sized(i.url, "small")}
        alt=""
        loading="lazy"
        decoding="async"
        data-coming={state === "coming" || undefined}
        onLoad={() => setState("here")}
        onError={() => setState("failed")}
      />
    </>
  );
}
