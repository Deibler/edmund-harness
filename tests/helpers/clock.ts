/**
 * Time that passes only when there is nothing left to do.
 *
 * A test about a debounce, a silence or a timer used to wait for it in real
 * time, beside real work whose length depends on the machine. When a CI runner
 * stopped for a second, "150 ms into the sentence" was after its end, and a
 * test failed in a change that never touched it.
 *
 * Between `ownTime()` and `stop()` every timer, `Bun.sleep`, `Date` and
 * `performance` go by a clock of the test's own. It moves on a millisecond at
 * a time, once what was started has been done, so a machine that stops stops
 * this clock too, and three seconds of silence take a few milliseconds.
 *
 * It is for what happens inside the test's own process. Another process keeps
 * real time: wait for what it does, with `until` (wait.ts). And a loop that
 * waits for `Date.now()` to move, without letting anything else run, never ends.
 */
import { afterEach, beforeEach, jest, setSystemTime } from "bun:test";

/**
 * How long this process has really had to run, in microseconds. Every other
 * clock is a pretended one meanwhile, and this one stops when the machine does.
 */
export const ranFor = () => {
  const { user, system } = process.cpuUsage();
  return user + system;
};

let still = 0;
/**
 * The clock stands still until this is done: for what another process has to
 * do, which takes as long as it takes.
 */
export async function inNoTime<T>(work: Promise<T>): Promise<T> {
  still++;
  try {
    return await work;
  } finally {
    still--;
  }
}

/**
 * The thread was held for this long. Every timer of up to `due` then runs at
 * once, and before anything that arrived meanwhile is read, as after a real one.
 */
export function heldFor(ms: number, due: number): void {
  setSystemTime(new Date(Date.now() + ms));
  jest.advanceTimersByTime(due);
}

let running = 0;
/** Whether time is a test's own just now. */
export const timeIsOwn = () => running > 0;

export function ownTime(
  /**
   * Whether something is on its way that the clock has to wait for, for a test
   * that can say so exactly. Without it the clock is no faster than a real one
   * while a request is out or a worker thread is up, and takes its time while a
   * WebSocket is open.
   */
  busy?: () => boolean,
): { stop(): void } {
  jest.useFakeTimers();
  running++;
  let asking = 0;
  let sockets = 0;
  const { fetch, WebSocket, Worker } = globalThis;
  const countedFetch = Object.assign(
    (...args: Parameters<typeof fetch>) => {
      asking++;
      return fetch(...args).finally(() => asking--);
    },
    { preconnect: fetch.preconnect },
  );
  const CountedWebSocket = new Proxy(WebSocket, {
    construct(target, args, as) {
      const socket = Reflect.construct(target, args, as) as WebSocket;
      sockets++;
      socket.addEventListener("close", () => sockets--);
      return socket;
    },
  });
  // What a thread is doing cannot be seen from here either. Until 2026-12-31
  // its ten seconds were over before one that was slow to start had begun.
  const CountedWorker = new Proxy(Worker, {
    construct(target, args, as) {
      const thread = Reflect.construct(target, args, as) as Worker;
      asking++;
      thread.addEventListener("close", () => asking--, { once: true });
      return thread;
    },
  });
  globalThis.fetch = countedFetch;
  globalThis.WebSocket = CountedWebSocket;
  globalThis.Worker = CountedWorker;

  let stopped = false;
  let turns = 0;
  let moved = 0;
  // The next turn is asked for before this one is used. `expect().rejects`
  // runs the event loop from inside itself, and a clock that waited for its
  // own last step to return would stand still there.
  const step = () => {
    if (stopped) return;
    setImmediate(step);
    // Every other turn, so that what a step set going has one to run in. A
    // frame between two sockets of this process takes a turn or two each way.
    if (++turns % (sockets > 0 ? 10 : 2) || still > 0 || busy?.()) return;
    // Another thread does this work, so the turns here say nothing. The
    // clock goes on all the same: a stand-in server may wait on it to answer.
    if (!busy && asking > 0) {
      const now = ranFor();
      if (now - moved < 1_000) return;
      moved = now;
    }
    jest.advanceTimersByTime(1);
  };
  setImmediate(step);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      running--;
      if (globalThis.fetch === countedFetch) globalThis.fetch = fetch;
      if (globalThis.WebSocket === CountedWebSocket) globalThis.WebSocket = WebSocket;
      if (globalThis.Worker === CountedWorker) globalThis.Worker = Worker;
      jest.useRealTimers();
    },
  };
}

/** One test with a clock of its own, in a file whose others go by the real one. */
export const onItsOwnClock = (body: () => Promise<void>) => async () => {
  const clock = ownTime();
  try {
    await body();
  } finally {
    clock.stop();
  }
};

/** Every test of the file, or of the `describe` it is called in, has a clock of its own. */
export function inItsOwnTime(): void {
  let clock: { stop(): void } | null = null;
  beforeEach(() => {
    clock = ownTime();
  });
  afterEach(() => clock?.stop());
}
