/**
 * A `Bun.spawn` whose process has ended before the call returns. Bun calls
 * `onExit` from inside the call then, and an error thrown there does not reach
 * the caller (seen once on a busy CI runner, 2026-12-31).
 */
export function goneAtOnce(real: typeof Bun.spawn): typeof Bun.spawn {
  return ((cmd: string[], options: Bun.SpawnOptions.OptionsObject) => {
    const { onExit, ...rest } = options;
    const proc = real([process.execPath, "-e", ""], rest as never);
    proc.kill("SIGKILL");
    try {
      onExit?.(proc as never, 1, null, undefined);
    } catch {
      // Bun reports it and goes on.
    }
    return proc;
  }) as never;
}
