import { Liquid, type LiquidHandle } from "@/components/Liquid";
import { ArrowUpIcon, PlusIcon, SquareIcon } from "lucide-react";
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef } from "react";
import { stop } from "../state/actions";
import { isEmpty, isReady, sendDraft, setText, useDraft } from "../state/draft";
import { addFiles } from "../state/draft-files";
import { useTaskId, useThread } from "../state/in-task";
import { AboutChip } from "./AboutChip";
import { DraftFiles } from "./DraftFiles";

const touch = matchMedia("(pointer: coarse)");

/**
 * Where a message is written, to the conversation or in the task it stands in. Enter sends; on a phone it starts a new line. The drop beside the
 * field fills once there is something to send, and stops him while he works.
 */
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
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const glass = useRef<LiquidHandle>(null);
  const answered = useRef(0);

  // Ready to be written in. A phone's keyboard comes up only when it was asked for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another task is another message
  useEffect(() => {
    if (!shown || (touch.matches && asked === answered.current)) return;
    answered.current = asked;
    const el = field.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [shown, asked, task]);

  const send = () => {
    if (!sendDraft(task)) return;
    glass.current?.touch(1);
    onSent?.();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.shiftKey || touch.matches) return;
    // The Enter that ends a word in Japanese or Chinese. Safari only says so by its number.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  };
  const onPaste = (e: ClipboardEvent) => {
    if (e.clipboardData.files.length === 0) return;
    e.preventDefault();
    addFiles(task, e.clipboardData.files);
  };
  const stopping = running && empty;

  return (
    <div data-tour="write">
      {notice ? (
        <p role="alert" className="arrive px-4 pb-2 text-[0.8125rem] text-destructive">
          {notice}
        </p>
      ) : null}
      <Liquid ref={glass} fill={ready ? 1 : 0} className="composer">
        <div data-drop className="composer-field">
          <AboutChip />
          <DraftFiles />
          <div className="flex items-end">
            <button
              type="button"
              className="composer-add"
              aria-label="Attach files"
              onClick={() => picker.current?.click()}
            >
              <PlusIcon />
            </button>
            <textarea
              ref={field}
              value={text}
              onChange={(e) => setText(task, e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              rows={1}
              aria-label={placeholder}
              placeholder={placeholder}
            />
          </div>
        </div>
        <button
          type="button"
          data-drop
          className="glass-button"
          data-ready={ready || undefined}
          aria-label={stopping ? "Stop" : "Send"}
          disabled={!ready && !stopping}
          onClick={stopping ? () => stop(task) : send}
        >
          {stopping ? <SquareIcon className="size-4! fill-current" /> : <ArrowUpIcon />}
        </button>
      </Liquid>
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
