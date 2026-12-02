import {
  useLetIn,
  useMessageMedia,
  useSendText,
  useThreadMessages,
  useThreads,
} from "@/features/texts/useTexts";
import "@/features/texts/texts.css";
import type {
  SmsHeldSender,
  SmsPerson,
  SmsThread,
  SmsThreadMessage,
  SmsThreadsResponse,
} from "@api/types";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

/**
 * The text-message line as a messaging app: conversations on the left, the
 * open one on the right, a field to type in. It is the assistant's side of
 * the line, so what it sent is on the right, in the green of a text message.
 *
 * It takes the whole window (it is mounted outside the dashboard's shell) so
 * it can be opened as an app of its own.
 */

const HOUR = 3_600_000;

/** A North American number the way people write one; anything else as it is. */
function prettyPhone(handle: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(handle);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : handle;
}

function initials(p: SmsPerson): string | null {
  if (!p.named) return null;
  const words = p.name.split(/\s+/).filter(Boolean);
  const first = words[0]?.[0] ?? "";
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "";
  return (first + last).toUpperCase() || null;
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The time beside a conversation in the list. */
function listTime(ms: number, now = new Date()): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (sameDay(d, now)) return clock(d);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  if (now.getTime() - ms < 6 * 24 * HOUR) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" });
}

/** The day a run of messages belongs to, as the line above it. */
function stampDay(ms: number, now = new Date()): string {
  const d = new Date(ms);
  if (sameDay(d, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  return d.toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

function PersonGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8.2" r="4.4" />
      <path d="M3.2 21.5c.5-4.6 4.2-7.3 8.8-7.3s8.3 2.7 8.8 7.3z" />
    </svg>
  );
}

function Avatar({ person, small }: { person: SmsPerson; small?: boolean }) {
  const letters = initials(person);
  return <span className={`tx-avatar${small ? " sm" : ""}`}>{letters ?? <PersonGlyph />}</span>;
}

function ThreadAvatar({ thread }: { thread: SmsThread }) {
  if (thread.kind === "dm" || thread.participants.length < 2) {
    const p = thread.participants[0] ?? { handle: thread.id, name: thread.title, named: false };
    return <Avatar person={p} />;
  }
  return (
    <span className="tx-avatar group">
      <Avatar person={thread.participants[0]!} />
      <Avatar person={thread.participants[1]!} />
    </span>
  );
}

type Selection = { kind: "thread"; id: string } | { kind: "held"; handle: string } | null;

export function TextsPage() {
  const threads = useThreads();
  const [params, setParams] = useSearchParams();
  const [filter, setFilter] = useState("");

  useEffect(() => {
    const before = document.title;
    document.title = "Texts";
    return () => {
      document.title = before;
    };
  }, []);

  const data = threads.data;
  const selection: Selection = params.get("held")
    ? { kind: "held", handle: params.get("held")! }
    : params.get("c")
      ? { kind: "thread", id: params.get("c")! }
      : null;
  const select = (s: Selection) => {
    if (!s) setParams({}, { replace: true });
    else if (s.kind === "thread") setParams({ c: s.id });
    else setParams({ held: s.handle });
  };

  // On a wide window something is always open: the newest conversation.
  const first = data?.threads[0]?.id;
  useEffect(() => {
    if (!selection && first && window.matchMedia("(min-width: 721px)").matches) {
      setParams({ c: first }, { replace: true });
    }
  }, [selection, first, setParams]);

  const q = filter.trim().toLowerCase();
  const matches = (people: SmsPerson[], extra: string) =>
    !q ||
    extra.toLowerCase().includes(q) ||
    people.some((p) => p.name.toLowerCase().includes(q) || p.handle.includes(q));
  const shownThreads = (data?.threads ?? []).filter((t) =>
    matches(t.participants, `${t.title} ${t.preview}`),
  );
  const shownHeld = (data?.held ?? []).filter((h) => matches([h.person], ""));

  const openThread =
    selection?.kind === "thread" ? data?.threads.find((t) => t.id === selection.id) : undefined;
  const openHeld =
    selection?.kind === "held"
      ? data?.held.find((h) => h.person.handle === selection.handle)
      : undefined;

  return (
    <div className="tx" data-pane={selection ? "thread" : "list"}>
      <aside className="tx-side">
        <div className="tx-side-head">
          <div className="tx-side-title">
            <h1>Texts</h1>
            {data?.enabled ? <span>{prettyPhone(data.line.number)}</span> : null}
          </div>
          <input
            className="tx-search"
            type="search"
            placeholder="Search"
            aria-label="Search conversations"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        <nav className="tx-list" aria-label="Conversations">
          {threads.isLoading ? <div className="tx-empty">Loading</div> : null}
          {threads.isError ? (
            <div className="tx-empty">The conversations could not be read.</div>
          ) : null}
          {data && !data.enabled ? (
            <div className="tx-empty">The text-message line is off in config.toml.</div>
          ) : null}
          {shownHeld.length > 0 ? <div className="tx-section">Held, not let in</div> : null}
          {shownHeld.map((h) => {
            const last = h.texts[h.texts.length - 1];
            return (
              <button
                type="button"
                key={`held-${h.person.handle}`}
                className="tx-row"
                aria-current={
                  selection?.kind === "held" && selection.handle === h.person.handle
                    ? "true"
                    : undefined
                }
                onClick={() => select({ kind: "held", handle: h.person.handle })}
              >
                <Avatar person={h.person} />
                <span className="tx-row-main">
                  <span className="tx-row-top">
                    <span className="tx-row-name">
                      <span className="tx-held-dot" />
                      {h.person.name}
                    </span>
                    <span className="tx-row-time">{last ? listTime(last.atMs) : ""}</span>
                  </span>
                  <span className="tx-row-sub">
                    {last?.text || (last?.attachment ? "Attachment" : "")}
                  </span>
                </span>
              </button>
            );
          })}
          {shownHeld.length > 0 && shownThreads.length > 0 ? (
            <div className="tx-section">Conversations</div>
          ) : null}
          {shownThreads.map((t) => (
            <button
              type="button"
              key={t.id}
              className="tx-row"
              aria-current={
                selection?.kind === "thread" && selection.id === t.id ? "true" : undefined
              }
              onClick={() => select({ kind: "thread", id: t.id })}
            >
              <ThreadAvatar thread={t} />
              <span className="tx-row-main">
                <span className="tx-row-top">
                  <span className="tx-row-name">{t.title}</span>
                  <span className="tx-row-time">{listTime(t.lastAtMs)}</span>
                </span>
                <span className="tx-row-sub">{t.preview || "No messages yet"}</span>
              </span>
            </button>
          ))}
          {data?.enabled && shownThreads.length === 0 && shownHeld.length === 0 ? (
            <div className="tx-empty">
              {q ? "No conversation matches." : "No conversations yet."}
            </div>
          ) : null}
        </nav>
        <a className="tx-side-foot" href="/">
          Dashboard
        </a>
      </aside>

      <main className="tx-main">
        {openThread && data ? (
          <ThreadView
            key={openThread.id}
            thread={openThread}
            line={data.line}
            onBack={() => select(null)}
          />
        ) : openHeld ? (
          <HeldView
            key={openHeld.person.handle}
            held={openHeld}
            onBack={() => select(null)}
            onLetIn={(handle) => select({ kind: "thread", id: handle })}
          />
        ) : (
          <div className="tx-empty">
            {selection && data
              ? "That conversation is no longer here."
              : "No conversation selected"}
          </div>
        )}
      </main>
    </div>
  );
}

function Head({
  title,
  detail,
  onBack,
}: {
  title: string;
  detail: string;
  onBack: () => void;
}) {
  return (
    <header className="tx-head">
      <button type="button" className="tx-back" onClick={onBack}>
        Back
      </button>
      <span className="tx-head-to">To:</span>
      <span className="tx-head-name">{title}</span>
      <span className="tx-head-detail">{detail}</span>
    </header>
  );
}

type Row =
  | { type: "stamp"; key: string; atMs: number; first: boolean }
  | { type: "sender"; key: string; name: string }
  | {
      type: "msg";
      key: string;
      m: SmsThreadMessage;
      runStart: boolean;
      runEnd: boolean;
    };

/** Lay messages out as runs: a time line where there was a gap, a name where the speaker changes in a group. */
function layout(messages: SmsThreadMessage[], isGroup: boolean): Row[] {
  const rows: Row[] = [];
  const who = (m: SmsThreadMessage) => (m.fromMe ? "me" : (m.from?.handle ?? "?"));
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const prev = messages[i - 1];
    const next = messages[i + 1];
    const gap = !prev || m.atMs - prev.atMs > HOUR;
    if (gap) rows.push({ type: "stamp", key: `s${m.id}`, atMs: m.atMs, first: !prev });
    const runStart = gap || who(prev!) !== who(m);
    const runEnd = !next || next.atMs - m.atMs > HOUR || who(next) !== who(m);
    if (runStart && isGroup && !m.fromMe && m.from) {
      rows.push({ type: "sender", key: `n${m.id}`, name: m.from.name });
    }
    rows.push({ type: "msg", key: `m${m.id}`, m, runStart, runEnd });
  }
  return rows;
}

function ThreadView({
  thread,
  line,
  onBack,
}: {
  thread: SmsThread;
  line: SmsThreadsResponse["line"];
  onBack: () => void;
}) {
  const query = useThreadMessages(thread.id);
  const messages = useMemo(
    () => [...(query.data?.pages ?? [])].reverse().flatMap((p) => p.messages),
    [query.data],
  );
  const isGroup = thread.kind === "group";
  const rows = useMemo(() => layout(messages, isGroup), [messages, isGroup]);

  // Stay at the newest message unless the reader has scrolled up to read;
  // when an earlier page is added above, keep what they were reading in place.
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const heightBefore = useRef<number | null>(null);
  const lastId = messages[messages.length - 1]?.id ?? 0;
  const firstId = messages[0]?.id ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the newest or oldest message changes
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (heightBefore.current !== null) {
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
    } else if (pinned.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lastId, firstId]);
  const onScroll = () => {
    const el = scroller.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  const loadEarlier = () => {
    heightBefore.current = scroller.current?.scrollHeight ?? null;
    void query.fetchNextPage();
  };
  // A picture that loads after the scroll would leave the newest message off screen.
  const onMediaLoad = () => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  };

  const detail = isGroup
    ? `${thread.participants.length} people`
    : thread.participants[0]?.named
      ? prettyPhone(thread.participants[0].handle)
      : "";

  return (
    <>
      <Head title={thread.title} detail={detail} onBack={onBack} />
      <div className="tx-scroll" ref={scroller} onScroll={onScroll}>
        {query.isLoading ? <div className="tx-empty">Loading</div> : null}
        {query.isError ? <div className="tx-empty">The messages could not be read.</div> : null}
        {query.hasNextPage ? (
          <button
            type="button"
            className="tx-earlier"
            onClick={loadEarlier}
            disabled={query.isFetchingNextPage}
          >
            {query.isFetchingNextPage ? "Loading" : "Earlier messages"}
          </button>
        ) : null}
        {!query.isLoading && messages.length === 0 && !query.isError ? (
          <div className="tx-empty">No messages yet</div>
        ) : null}
        {rows.map((r) => {
          if (r.type === "stamp") {
            return (
              <div className="tx-stamp" key={r.key}>
                {r.first && !query.hasNextPage ? (
                  <>
                    Text Message
                    <br />
                  </>
                ) : null}
                <b>{stampDay(r.atMs)}</b> {clock(new Date(r.atMs))}
              </div>
            );
          }
          if (r.type === "sender") {
            return (
              <div className="tx-sender" key={r.key}>
                {r.name}
              </div>
            );
          }
          const { m } = r;
          const cls = `tx-msg${m.fromMe ? " me" : ""}${r.runStart ? " run-start" : ""}${r.runEnd ? " run-end" : ""}`;
          return (
            <div className={cls} key={r.key} title={new Date(m.atMs).toLocaleString()}>
              {isGroup && !m.fromMe ? (
                r.runEnd && m.from ? (
                  <Avatar person={m.from} small />
                ) : (
                  <span className="tx-msg-gutter" />
                )
              ) : null}
              <div className="tx-stack">
                {m.attachments > 0 ? <Media messageId={m.id} onLoad={onMediaLoad} /> : null}
                {m.text ? (
                  <div className="tx-bubble tail">
                    <span>
                      <Linked text={m.text} />
                    </span>
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      <Composer
        thread={thread}
        line={line}
        onSent={() => {
          pinned.current = true;
        }}
      />
    </>
  );
}

/** A message's words, with any web address in them made a link. */
function Linked({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        // A full stop or bracket that ends the sentence is not part of the address.
        const trail = /[.,;:!?)\]]+$/.exec(part)?.[0] ?? "";
        const href = trail ? part.slice(0, -trail.length) : part;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one message never reorder
          <span key={i}>
            <a href={href} target="_blank" rel="noreferrer">
              {href}
            </a>
            {trail}
          </span>
        );
      })}
    </>
  );
}

function Media({ messageId, onLoad }: { messageId: number; onLoad: () => void }) {
  const media = useMessageMedia(messageId, true);
  if (media.isLoading) return <div className="tx-file">Loading attachment</div>;
  if (media.isError || !media.data) {
    return <div className="tx-file">Attachment could not be loaded</div>;
  }
  return (
    <>
      {media.data.items.map((item) => {
        const src = `/api/sms/media/${messageId}/${item.index}`;
        const type = item.contentType.toLowerCase();
        if (type.startsWith("image/")) {
          return (
            <a key={item.index} href={src} target="_blank" rel="noreferrer">
              <img className="tx-media" src={src} alt="Attached" loading="lazy" onLoad={onLoad} />
            </a>
          );
        }
        if (type.startsWith("audio/")) {
          return (
            // biome-ignore lint/a11y/useMediaCaption: a voice memo someone texted has no caption track
            <audio key={item.index} className="tx-media-audio" controls preload="none" src={src} />
          );
        }
        if (type.startsWith("video/")) {
          return (
            // biome-ignore lint/a11y/useMediaCaption: a video someone texted has no caption track
            <video
              key={item.index}
              className="tx-media"
              controls
              preload="metadata"
              src={src}
              onLoadedMetadata={onLoad}
            />
          );
        }
        return (
          <a key={item.index} className="tx-file" href={src}>
            {item.filename ?? `Attached ${item.kind}`}
            <small>Download</small>
          </a>
        );
      })}
    </>
  );
}

function Composer({
  thread,
  line,
  onSent,
}: {
  thread: SmsThread;
  line: SmsThreadsResponse["line"];
  onSent: () => void;
}) {
  const send = useSendText();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // The field grows with what is typed, up to the CSS max-height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the text changes
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const ready = line.canSend && text.trim().length > 0 && !send.isPending;
  const submit = async () => {
    if (!ready) return;
    setError(null);
    try {
      await send.mutateAsync({ threadId: thread.id, text: text.trim() });
      setText("");
      onSent();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="tx-compose">
      <div className="tx-compose-box">
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={line.canSend ? "Text Message" : "Sending is not available"}
          aria-label="Message"
          disabled={!line.canSend || send.isPending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button
          type="button"
          className="tx-send"
          aria-label="Send"
          disabled={!ready}
          onClick={() => void submit()}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 13V3.5M3.8 7.4 8 3.2l4.2 4.2" />
          </svg>
        </button>
      </div>
      <div className="tx-compose-note">
        <span>
          Sends as {line.name} from {prettyPhone(line.number)}
          {thread.kind === "group" ? ", to everyone in the group" : ""}
        </span>
        {error ? <span className="err">Not sent: {error}</span> : null}
      </div>
    </div>
  );
}

function HeldView({
  held,
  onBack,
  onLetIn,
}: {
  held: SmsHeldSender;
  onBack: () => void;
  onLetIn: (handle: string) => void;
}) {
  const letIn = useLetIn();
  const [error, setError] = useState<string | null>(null);
  const admit = async () => {
    setError(null);
    try {
      await letIn.mutateAsync(held.person.handle);
      onLetIn(held.person.handle);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <Head
        title={held.person.name}
        detail={held.person.named ? prettyPhone(held.person.handle) : ""}
        onBack={onBack}
      />
      <div className="tx-banner">
        <p>
          <b>This number has not been let in.</b>
          Nothing below was answered. Letting it in hands these texts to the assistant to answer,
          and later ones go straight through.
          {error ? <span className="err"> Could not let it in: {error}</span> : null}
        </p>
        <button type="button" className="tx-pill" disabled={letIn.isPending} onClick={admit}>
          {letIn.isPending ? "Letting in" : "Let in"}
        </button>
      </div>
      <div className="tx-scroll">
        {held.texts.map((t, i) => (
          <div key={`${t.atMs}-${i}`} style={{ display: "contents" }}>
            {i === 0 || t.atMs - held.texts[i - 1]!.atMs > HOUR ? (
              <div className="tx-stamp">
                <b>{stampDay(t.atMs)}</b> {clock(new Date(t.atMs))}
              </div>
            ) : null}
            <div className={`tx-msg${i === held.texts.length - 1 ? " run-end" : ""}`}>
              <div className="tx-stack">
                <div className="tx-bubble tail">
                  <span>{t.text || "Attachment (shown once the number is let in)"}</span>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
