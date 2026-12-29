/**
 * Run a command without holding the daemon's thread.
 *
 * The daemon has one thread, and a synchronous child process stops all of it:
 * no message is read, no timer fires, nothing is sent until the child exits.
 * Quitting FaceTime that way took 105 minutes of the thread over two days
 * (2026-12-02 and 12-03). `tests/sync-spawn.test.ts` holds what the daemon
 * loads to a list of the synchronous spawns that are allowed, each with its
 * reason; anything else uses this.
 *
 * Never throws. A command that cannot be started comes back with a null code
 * and the reason in `stderr`; one that runs past `timeoutMs` is killed and
 * comes back with `timedOut`.
 */

export type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type CommandOptions = {
  timeoutMs?: number;
  cwd?: string;
  /** Written to the command's standard input, which is then closed. */
  input?: string | Uint8Array;
};

/**
 * The same command, ended by the system after so many seconds of work. A time
 * limit is kept by whoever started the command, and a file made to be read for
 * ever goes on being read, on a whole core, once that process is gone: one was
 * found half an hour later (2026-12-23). For anything that opens what other
 * people sent.
 */
export const withCpuLimit = (argv: string[], seconds: number): string[] => [
  "/bin/sh",
  "-c",
  `ulimit -t ${Math.ceil(seconds)}; exec "$@"`,
  "sh",
  ...argv,
];

export async function runCommand(
  argv: string[],
  opts: CommandOptions = {},
): Promise<CommandResult> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(argv, {
      cwd: opts.cwd,
      // A copy of bytes: the DOM's BlobPart takes only an ArrayBuffer-backed
      // view, and the portal's typecheck reads this file with the DOM types.
      stdin:
        opts.input === undefined
          ? "ignore"
          : new Blob([typeof opts.input === "string" ? opts.input : new Uint8Array(opts.input)]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return { code: null, stdout: "", stderr: (err as Error).message, timedOut: false };
  }
  let timedOut = false;
  const timer =
    opts.timeoutMs === undefined
      ? null
      : setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ]);
    return { code: timedOut ? null : code, stdout, stderr, timedOut };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
