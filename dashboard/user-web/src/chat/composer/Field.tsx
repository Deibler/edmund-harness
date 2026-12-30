import { Liquid, type LiquidHandle } from "@/components/Liquid";
import { ArrowUpIcon, SquareIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useRef,
} from "react";

const touch = matchMedia("(pointer: coarse)");

/**
 * A field to write in and the drop beside it, which fills once there is
 * something to send. Enter sends; on a phone it starts a new line. Where
 * `onStop` is given the drop stops him instead.
 */
export function Field({
  value,
  onChange,
  onSend,
  onStop,
  onPaste,
  ready,
  notice,
  placeholder,
  over,
  start,
  ref,
}: {
  value: string;
  onChange: (text: string) => void;
  /** Whether there was something to send. */
  onSend: () => boolean;
  onStop?: () => void;
  onPaste?: (e: ClipboardEvent) => void;
  ready: boolean;
  /** Why what they did could not be done. */
  notice: string | null;
  placeholder: string;
  /** What stands in the glass over the words, and before them. */
  over?: ReactNode;
  start?: ReactNode;
  ref?: Ref<{ focus: () => void }>;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const glass = useRef<LiquidHandle>(null);
  useImperativeHandle(ref, () => ({
    focus: () => {
      const el = field.current;
      el?.focus({ preventScroll: true });
      el?.setSelectionRange(el.value.length, el.value.length);
    },
  }));

  const send = () => {
    if (onSend()) glass.current?.touch(1);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.shiftKey || touch.matches) return;
    // The Enter that ends a word in Japanese or Chinese. Safari only says so by its number.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  };
  return (
    <>
      {notice ? (
        <p role="alert" className="arrive px-4 pb-2 text-[0.8125rem] text-destructive">
          {notice}
        </p>
      ) : null}
      <Liquid ref={glass} fill={ready ? 1 : 0} className="composer">
        <div data-drop className="composer-field">
          {over}
          <div className="flex items-end">
            {start}
            <textarea
              ref={field}
              value={value}
              onChange={(e) => onChange(e.target.value)}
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
          aria-label={onStop ? "Stop" : "Send"}
          disabled={!ready && !onStop}
          onClick={onStop ?? send}
        >
          {onStop ? <SquareIcon className="size-4! fill-current" /> : <ArrowUpIcon />}
        </button>
      </Liquid>
    </>
  );
}
