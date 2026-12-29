import { PlusIcon } from "lucide-react";
import { type ClipboardEvent, useEffect, useRef } from "react";
import { stop } from "../state/actions";
import { isEmpty, isReady, sendDraft, setText, useDraft } from "../state/draft";
import { addFiles } from "../state/draft-files";
import { useTaskId, useThread } from "../state/in-task";
import { AboutChip } from "./AboutChip";
import { DraftFiles } from "./DraftFiles";
import { Field } from "./Field";

const touch = matchMedia("(pointer: coarse)");

/** Where a message is written, to the conversation or in the task it stands in. */
export function Composer({
  shown,
  placeholder = "Message Edmund",
  onSent,
}: {
  /** It is on the page being looked at. */
  shown: boolean;
  placeholder?: string;
  onSent?: () => void;
}) {
  const task = useTaskId();
  const text = useDraft((d) => d.text);
  const ready = useDraft(isReady);
  const empty = useDraft(isEmpty);
  const notice = useDraft((d) => d.notice);
  const asked = useDraft((d) => d.asked);
  const running = useThread().turn !== null;
  const field = useRef<{ focus: () => void }>(null);
  const picker = useRef<HTMLInputElement>(null);
  const answered = useRef(0);

  // Ready to be written in. A phone's keyboard comes up only when it was asked for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another task is another message
  useEffect(() => {
    if (!shown || (touch.matches && asked === answered.current)) return;
    answered.current = asked;
    field.current?.focus();
  }, [shown, asked, task]);

  const send = () => {
    if (!sendDraft(task)) return false;
    onSent?.();
    return true;
  };
  const onPaste = (e: ClipboardEvent) => {
    if (e.clipboardData.files.length === 0) return;
    e.preventDefault();
    addFiles(task, e.clipboardData.files);
  };

  return (
    <div data-tour="write">
      <Field
        ref={field}
        value={text}
        onChange={(t) => setText(task, t)}
        onSend={send}
        onStop={running && empty ? () => stop(task) : undefined}
        onPaste={onPaste}
        ready={ready}
        notice={notice}
        placeholder={placeholder}
        over={
          <>
            <AboutChip />
            <DraftFiles />
          </>
        }
        start={
          <button
            type="button"
            className="composer-add"
            aria-label="Attach files"
            onClick={() => picker.current?.click()}
          >
            <PlusIcon />
          </button>
        }
      />
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          addFiles(task, e.target.files ?? []);
          e.target.value = "";
        }}
      />
    </div>
  );
}
