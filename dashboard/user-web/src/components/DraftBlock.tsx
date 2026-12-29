import { copyText } from "@/lib/copy";
import { MailIcon } from "lucide-react";
import { CopyButton } from "./CopyButton";
import { Button } from "./ui/button";

/** What a mail program takes in an address before some of them cut it off. */
const MAILTO_CHARS = 1_800;

const PILL = "h-9 rounded-full px-4";

type Draft = { to: string; subject: string; body: string };

/** "To:" and "Subject:" lines at the top, and the words after them. */
export function readDraft(text: string): Draft {
  const draft: Draft = { to: "", subject: "", body: "" };
  const lines = text.trim().split("\n");
  while (lines.length > 0) {
    const [, name, value] = lines[0]?.match(/^(to|subject):\s*(.*)$/i) ?? [];
    if (!name) break;
    draft[name.toLowerCase() as "to" | "subject"] = value ?? "";
    lines.shift();
  }
  return { ...draft, body: lines.join("\n").trim() };
}

function mailLink({ to, subject, body }: Draft): string | null {
  const url = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replaceAll("\n", "\r\n"))}`;
  return url.length <= MAILTO_CHARS ? url : null;
}

/** Words to be sent from somewhere else, on their own sheet and one press from the clipboard. */
export function DraftBlock({ text }: { text: string }) {
  const draft = readDraft(text);
  const mail = draft.subject ? mailLink(draft) : null;
  return (
    <figure className="draft-block">
      {draft.to || draft.subject ? (
        <figcaption>
          {draft.to ? <DraftLine name="To" value={draft.to} /> : null}
          {draft.subject ? <DraftLine name="Subject" value={draft.subject} /> : null}
        </figcaption>
      ) : null}
      <div className="draft-words">{draft.body}</div>
      <div data-control="" className="draft-actions">
        <CopyButton
          words
          label={draft.subject ? "Copy message" : "Copy"}
          copy={() => copyText(draft.body)}
          className={`${PILL} bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground`}
        />
        {mail ? (
          <Button
            variant="ghost"
            className={`${PILL} no-underline!`}
            nativeButton={false}
            render={
              <a href={mail}>
                <MailIcon className="size-3.5" /> Open in mail
              </a>
            }
          />
        ) : null}
      </div>
    </figure>
  );
}

function DraftLine({ name, value }: { name: string; value: string }) {
  return (
    <div className="draft-line">
      <span className="text-muted-foreground">{name}</span>
      <span className="min-w-0 flex-1 font-medium">{value}</span>
      <CopyButton copy={() => copyText(value)} label={`Copy ${name.toLowerCase()}`} />
    </div>
  );
}
