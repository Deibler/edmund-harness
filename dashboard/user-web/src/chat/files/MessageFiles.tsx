import {
  Attachment,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { fmtBytes } from "@/lib/format";
import type { ChatFile } from "@api/chat/types";
import { DownloadButton } from "./DownloadButton";
import { describe, sized, view } from "./file";

/** A file as a card: press it to look, or the arrow to keep it. */
export function FileCard({ file }: { file: ChatFile }) {
  const { word, icon: Icon } = describe(file.name, file.kind);
  const about = [word, file.bytes ? fmtBytes(file.bytes) : null];
  return (
    <Attachment className="w-80 max-w-full bg-card">
      <AttachmentMedia className="bg-accent text-accent-foreground">
        <Icon />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{file.name}</AttachmentTitle>
        <AttachmentDescription>
          {file.url ? about.filter(Boolean).join(" · ") : "Open it in Messages"}
        </AttachmentDescription>
      </AttachmentContent>
      {file.url ? (
        <>
          <AttachmentTrigger aria-label={`Open ${file.name}`} onClick={() => view(file)} />
          <AttachmentActions>
            <DownloadButton words variant="outline" file={{ name: file.name, url: file.url }} />
          </AttachmentActions>
        </>
      ) : null}
    </Attachment>
  );
}

/**
 * Pictures and video sit in a frame whose height is known before they load, so
 * nothing below them moves when they arrive.
 */
const FRAME = "h-64 max-w-full rounded-xl bg-muted object-cover ring-1 ring-foreground/8 sm:h-72";

function MessageFile({ file }: { file: ChatFile }) {
  const { url } = file;
  if (!url || file.kind === "file") return <FileCard file={file} />;
  if (file.kind === "image") {
    return (
      <button
        type="button"
        onClick={() => view(file)}
        className="max-w-full cursor-zoom-in rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <img
          src={sized(url, "large")}
          alt={file.name}
          loading="lazy"
          decoding="async"
          className={`${FRAME} min-w-32`}
        />
      </button>
    );
  }
  if (file.kind === "video") {
    // biome-ignore lint/a11y/useMediaCaption: people's own clips have no caption track
    return <video src={url} controls playsInline preload="metadata" className={FRAME} />;
  }
  return (
    // biome-ignore lint/a11y/useMediaCaption: voice memos have no caption track
    <audio
      src={sized(url, "large")}
      controls
      preload="none"
      className="h-11 w-72 max-w-full"
      aria-label={file.name}
    />
  );
}

export function MessageFiles({ files }: { files: ChatFile[] }) {
  if (files.length === 0) return null;
  return (
    <div className="flex max-w-full flex-wrap gap-2 group-data-[align=end]/message:justify-end">
      {files.map((file, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a message's files do not move
        <MessageFile key={i} file={file} />
      ))}
    </div>
  );
}
