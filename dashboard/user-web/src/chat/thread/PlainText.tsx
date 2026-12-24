import { WebLink } from "@/components/Markdown";
import { Fragment } from "react";

const ADDRESS = /(https?:\/\/[^\s<>"]+[^\s<>"'.,;:!?)\]])/g;

/** A text exactly as it was sent, with its addresses made into links. */
export function PlainText({ text }: { text: string }) {
  return (
    <span className="prose-text whitespace-pre-wrap">
      {text.split(ADDRESS).map((part, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one fixed text
        <Fragment key={i}>
          {i % 2 ? <WebLink href={part}>{part.replace(/^https?:\/\/(www\.)?/, "")}</WebLink> : part}
        </Fragment>
      ))}
    </span>
  );
}
