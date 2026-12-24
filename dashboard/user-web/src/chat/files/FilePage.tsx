import { CopyButton } from "@/components/CopyButton";
import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import { copyShown } from "@/lib/copy";
import { fmtBytes } from "@/lib/format";
import { useRoom } from "@/lib/room";
import type { ChatFile, LibraryItem } from "@api/chat/types";
import { ExternalLinkIcon } from "lucide-react";
import { useRef } from "react";
import { Loaded } from "../parts/Loaded";
import { DownloadButton } from "./DownloadButton";
import { FileView, isText } from "./FileView";
import { ShareButton } from "./ShareButton";
import { asFile, describe, seenFile } from "./file";
import { extensionOf, keyOf } from "./kind";

/** A file on a page of its own, with what can be done with it. */
export default function FilePage({ id }: { id: string }) {
  const seen = seenFile(id);
  if (seen) return <OneFile file={seen} />;
  return (
    <Loaded<{ items: LibraryItem[] }> from="/library">
      {({ items }) => {
        const item = items.find((i) => keyOf(i.url) === id);
        return item ? <OneFile file={asFile(item)} /> : <Empty>This file is no longer here.</Empty>;
      }}
    </Loaded>
  );
}

function OneFile({ file }: { file: ChatFile }) {
  const url = file.url ?? "";
  const room = useRoom();
  const shown = useRef<HTMLDivElement>(null);
  const { word } = describe(file.name, file.kind);
  const copy = async () => {
    const text = shown.current?.querySelector<HTMLElement>("[data-copy]");
    if (text) await copyShown(text);
  };
  return (
    <div className="file-page">
      <header>
        <h1>{file.name}</h1>
        <p className="tnum">
          {[word, file.bytes ? fmtBytes(file.bytes) : ""].filter(Boolean).join(" · ")}
        </p>
      </header>
      <div className="file-actions">
        {isText(file) ? <CopyButton words label="Copy all" copy={copy} /> : null}
        {room ? (
          <DownloadButton words variant="default" file={{ name: file.name, url }} />
        ) : (
          <>
            {extensionOf(file.name) === "PDF" ? <OpenButton url={url} /> : null}
            <ShareButton file={{ name: file.name, url }} />
          </>
        )}
      </div>
      <div ref={shown} className="viewer">
        <FileView file={file} url={url} room={room} />
      </div>
    </div>
  );
}

/** In the browser's own viewer. */
function OpenButton({ url }: { url: string }) {
  return (
    <Button
      variant="secondary"
      nativeButton={false}
      render={
        <a href={url} target="_blank" rel="noopener noreferrer">
          <ExternalLinkIcon /> Open
        </a>
      }
    />
  );
}
