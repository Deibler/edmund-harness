import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { rideScrolled } from "@/lib/riders";
import { ArrowDownIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { Behind } from "./follow";
import { type Item, useFollow } from "./useFollow";

/** Rows take their real height at once, so scrolling back never lands somewhere else. */
const ITEM = "[content-visibility:visible]";

/** Nothing is said to have arrived, so nothing is stopped at. */
const NONE: Item[] = [];

/**
 * Things said one under another, opened at the end and kept there as more come
 * (follow.ts). The conversation is one of these, and so is the work of an agent.
 */
export function ThreadView<T extends Item>({
  items,
  busy,
  watching,
  openAt,
  came,
  before,
  after,
  children,
}: {
  items: readonly T[];
  busy: boolean;
  /** It is watched as it comes, not read: the end stays in view. */
  watching?: boolean;
  /** The id of what it opens at, when that is not the end. */
  openAt?: string;
  /** One more each time it is gone to, which is to its end. */
  came?: number;
  before?: ReactNode;
  after?: ReactNode;
  children: (item: T) => ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { behind, toEnd } = useFollow(watching ? NONE : items, busy, view, body, openAt, came);
  useLayoutEffect(
    () =>
      frame.current && view.current && body.current
        ? rideScrolled(frame.current, view.current, body.current)
        : undefined,
    [],
  );
  return (
    <MessageScrollerProvider defaultScrollPosition="end">
      <div className="flex min-h-0 flex-1 flex-col overflow-clip">
        <MessageScroller ref={frame}>
          <MessageScrollerViewport
            ref={view}
            className="scroll-fade [--scroll-fade-size:1.5rem] [overflow-anchor:none]"
          >
            <MessageScrollerContent
              ref={body}
              data-words=""
              aria-busy={busy}
              className="mx-auto w-full max-w-(--reading-width) gap-0 px-4 py-4 sm:px-6"
            >
              {before}
              {items.map((item) => (
                <MessageScrollerItem key={item.key} messageId={item.id} className={ITEM}>
                  {children(item)}
                </MessageScrollerItem>
              ))}
              {after}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <ToLatest behind={behind} onClick={toEnd} />
        </MessageScroller>
      </div>
    </MessageScrollerProvider>
  );
}

function ToLatest({ behind, onClick }: { behind: Behind; onClick: () => void }) {
  const shown = behind !== "no";
  return (
    <button
      type="button"
      className="to-latest"
      data-away={shown ? undefined : ""}
      tabIndex={shown ? 0 : -1}
      aria-hidden={!shown}
      aria-label="Go to the latest message"
      onClick={onClick}
    >
      {behind === "new" ? "New message" : null}
      <ArrowDownIcon />
    </button>
  );
}
