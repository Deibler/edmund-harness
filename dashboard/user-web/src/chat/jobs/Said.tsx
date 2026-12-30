import { WebLink } from "@/components/Markdown";
import type { JobLine } from "@api/chat/types";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { Folded } from "../parts/Folded";
import { Written } from "../thread/Written";

/** The words of one post, with what stands behind them. Whose they are is said around it. */
export function Said({ line: l }: { line: JobLine }) {
  return (
    <div className="said" data-wrong={l.wrong !== null || undefined}>
      <Folded>
        <Written text={l.text} />
      </Folded>
      {l.kind === "finding" ? <Behind line={l} /> : l.more ? <p>{moreOf(l)}</p> : null}
      {l.wrong !== null ? <p>Edmund marked this as wrong{l.wrong ? `: ${l.wrong}` : "."}</p> : null}
      {l.unanswered ? (
        <p className="note" data-waiting>
          Waiting for an answer
        </p>
      ) : null}
    </div>
  );
}

const LEADS: Partial<Record<JobLine["kind"], string>> = {
  question: "Going on with: ",
  stuck: "What would help: ",
};
const moreOf = ({ kind, more }: JobLine) => `${LEADS[kind] ?? ""}${more}`;

const isAddress = (text: string) => /^https?:/.test(text) && URL.canParse(text);
const nameOfSite = (address: string) => new URL(address).hostname.replace(/^www\./, "");

/** Where a finding is from. What it rests on opens under it. */
function Behind({ line: { more, source } }: { line: JobLine }) {
  const [open, setOpen] = useState(false);
  const from = source && isAddress(source) ? nameOfSite(source) : source;
  if (!more) return from ? <p>{from}</p> : null;
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="truncate">{from ?? "How it knows"}</span>
        <ChevronRightIcon />
      </button>
      <div className="fold" data-open={open} inert={!open}>
        <div>
          <Written text={more} />
          {source && isAddress(source) ? <WebLink href={source}>Open {from}</WebLink> : null}
        </div>
      </div>
    </>
  );
}
