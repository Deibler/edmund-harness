import type { ServerEvent } from "@api/chat/types";
import { resendWaiting } from "./actions";
import { refreshResources } from "./resource";
import { session, signedOut, start, threadOf, updateThread } from "./session";
import { readTasksAgain, saidInTask } from "./tasks";
import { withLatestPage, withLive, withMessages } from "./thread";

/** The line to the server, and what to do with what comes down it. */

/** Away longer than this, a phone or a laptop may have dropped the line without saying so. */
const STALE_MS = 20_000;
const RETRY_MS = 2_000;

function receive(event: ServerEvent): void {
  switch (event.type) {
    case "page":
      updateThread(null, (t) => withLatestPage(t, event.page));
      readTasksAgain();
      break;
    case "messages":
      if (event.task) saidInTask(event.task, event.messages);
      else updateThread(null, (t) => withMessages(t, event.messages, event.gone));
      break;
    case "turn": {
      const task = event.task ?? null;
      const running = threadOf(session.get(), task).turn !== null;
      updateThread(task, (t) => withLive(t, event));
      // A finished turn may have made a file, set a reminder or changed the notes.
      if (running && !event.turn) refreshResources();
      break;
    }
    case "text":
      updateThread(event.task ?? null, (t) => withLive(t, event));
      break;
    case "tasks":
      session.set({ tasks: event.tasks });
      break;
    case "work":
      session.set({ work: event.work });
      break;
    case "doing":
      session.set({ doing: event.doing });
      break;
    case "topics":
      session.set({ topics: event.topics });
      break;
    case "closed":
      session.set({ closed: event.closed });
      break;
    case "link":
      session.set({ up: event.up });
      if (event.up) void resendWaiting();
      break;
    case "signed-out":
      signedOut();
  }
}

/** Follow the conversation until the returned function is called. */
export function connect(): () => void {
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let hiddenAt = 0;
  let opened = false;

  const open = () => {
    clearTimeout(retry);
    source?.close();
    source = new EventSource("/api/live");
    source.onopen = () => {
      session.set({ connected: true });
      // The line was down, and a turn may have come and gone meanwhile.
      if (opened) refreshResources();
      opened = true;
    };
    source.onmessage = (e) => receive(JSON.parse(e.data as string) as ServerEvent);
    source.onerror = () => {
      session.set({ connected: false });
      // The browser reconnects by itself unless the server refused; then find out why.
      if (source?.readyState !== EventSource.CLOSED) return;
      retry = setTimeout(async () => {
        await start();
        if (session.get().phase === "ready") open();
      }, RETRY_MS);
    };
  };
  const onVisible = () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (Date.now() - hiddenAt > STALE_MS) open();
  };
  document.addEventListener("visibilitychange", onVisible);
  addEventListener("online", open);
  open();
  return () => {
    clearTimeout(retry);
    source?.close();
    document.removeEventListener("visibilitychange", onVisible);
    removeEventListener("online", open);
  };
}
