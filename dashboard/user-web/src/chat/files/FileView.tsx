import { Markdown } from "@/components/Markdown";
import type { ChatFile } from "@api/chat/types";
import { SheetView } from "./SheetView";
import { sized } from "./file";
import { SHEETS, extensionOf } from "./kind";
import { useText } from "./useText";

const PLAIN = new Set(["TXT", "JSON", "LOG", "XML", "YAML", "YML"]);
const TEXT_SHOWN = 400_000;

/** Whether what is in it is words, to be read here and copied. */
export function isText({ name, kind }: ChatFile): boolean {
  const type = extensionOf(name);
  return kind === "file" && (type === "MD" || PLAIN.has(type));
}

/** What is in a file, each kind in the way it is looked at. */
export function FileView({ file, url, room }: { file: ChatFile; url: string; room: boolean }) {
  const type = extensionOf(file.name);
  // Inside a page, a phone shows a PDF as one picture that does not scroll.
  if (file.kind === "image" || (type === "PDF" && !room)) {
    return (
      <img
        src={sized(url, "large")}
        alt={file.name}
        className="max-h-full max-w-full object-contain"
      />
    );
  }
  if (file.kind === "video") {
    // biome-ignore lint/a11y/useMediaCaption: people's own clips have no caption track
    return <video src={url} controls playsInline className="max-h-full max-w-full" />;
  }
  if (file.kind === "audio") {
    // biome-ignore lint/a11y/useMediaCaption: voice memos have no caption track
    return <audio src={sized(url, "large")} controls className="w-full max-w-md px-6" />;
  }
  if (SHEETS.has(type)) return <SheetView url={url} />;
  if (type === "PDF") return <iframe src={url} title={file.name} className="size-full" />;
  if (type === "HTML" || type === "HTM") {
    // A page Edmund made: it runs apart from this one, with no way back to it.
    return (
      <iframe src={url} title={file.name} sandbox="allow-scripts" className="size-full bg-white" />
    );
  }
  if (isText(file)) return <TextFile url={url} markdown={type === "MD"} />;
  return <p className="p-6 text-center text-muted-foreground">Download this file to open it.</p>;
}

function TextFile({ url, markdown }: { url: string; markdown: boolean }) {
  const { text, failed } = useText(url);
  if (failed) return <p className="p-6 text-muted-foreground">This file could not be read.</p>;
  if (text === null) return null;
  const shown = text.slice(0, TEXT_SHOWN);
  return (
    <div className="size-full overflow-auto">
      <div data-copy="" className="mx-auto max-w-(--reading-width) p-6">
        {markdown ? (
          <Markdown text={shown} />
        ) : (
          <pre className="font-mono text-[0.8125rem] whitespace-pre-wrap">{shown}</pre>
        )}
      </div>
    </div>
  );
}
