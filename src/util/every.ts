import { log } from "./log.ts";

/**
 * A repeating task that cannot take the process down with it.
 *
 * What a plain `setInterval` runs has nobody to catch it: one throw, or one
 * failed promise nobody awaits, ends the process (Bun 1.4.5; a promise only
 * once another timer fires, which in the daemon is at once). Most of the daemon's
 * timers write something, so one failed write on a full disk was enough, and
 * the next daemon met the same disk. A task that fails here is logged and
 * comes round again.
 *
 * `tests/every.test.ts` holds the daemon's code to it.
 */
export function every(
  ms: number,
  task: string,
  run: () => unknown,
): ReturnType<typeof setInterval> {
  return setInterval(guarded(task, run), ms);
}

/**
 * Keep going when a promise nobody waited for fails. For a daemon that has
 * finished starting: before that, a failure has to end it, or launchd would
 * have a process that answers nobody and no reason to start another. An
 * exception that was thrown and not caught still ends the process.
 */
export function surviveStrayRejections(): void {
  process.on("unhandledRejection", (reason) => {
    log.error("timer", "a promise nobody waited for failed; going on", {
      err:
        reason instanceof Error ? (reason.stack ?? reason.message).slice(0, 600) : String(reason),
    });
  });
}

/**
 * What `every` runs, for a task that something else starts. `run` returns its promise:
 * one that is dropped (`void work()`) cannot be caught here either.
 */
export function guarded(task: string, run: () => unknown): () => void {
  let failures = 0;
  const failed = (err: unknown) => {
    failures++;
    // The first, the second, the fourth: a task that fails every two seconds
    // is known after the first line.
    if (Math.log2(failures) % 1 !== 0) return;
    log.error("timer", "a task failed; it is tried again at its next turn", {
      task,
      times: failures,
      err: err instanceof Error ? (err.stack ?? err.message).slice(0, 600) : String(err),
    });
  };
  const worked = () => {
    if (failures === 0) return;
    log.info("timer", "a task that was failing works again", { task, failures });
    failures = 0;
  };
  return () => {
    try {
      const done = run();
      if (done instanceof Promise) done.then(worked, failed);
      else worked();
    } catch (err) {
      failed(err);
    }
  };
}
