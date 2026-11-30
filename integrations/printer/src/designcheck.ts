import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The check of the model itself, run on every slice.
 *
 * The slicer says what it will do with a shape; it does not say that a wall
 * is too thin to exist, that a part will tip, that two colours overlap, or
 * that a colour running up a wall costs a hundred purges. `cad-check`
 * (skills/printing/scripts/cad_check.py, in the shared CAD environment)
 * measures those on the model and draws it from six sides. It is run on the
 * sliced file, which holds the model as it will print: placed, scaled and
 * turned, with a filament for each part. Nothing here stops a print: the
 * findings go back with the slice for the model to act on.
 */

/** Where cad-setup.sh puts the checker. */
export const CAD_CHECK = join(homedir(), ".edmund", "cad", "bin", "cad-check");

export type DesignCheck = {
  /** False when the checker is not installed or did not finish. */
  ran: boolean;
  /** What to tell the model, ready to append to the slice result. */
  text: string;
  /** The picture with the flagged places marked, when anything was flagged. */
  flags: string | null;
  fail: number;
  warn: number;
};

const NOT_RUN = { flags: null, fail: 0, warn: 0 };

export async function designCheck(
  file: string,
  outDir: string,
  opts: { bin?: string; plate?: number; timeoutMs?: number } = {},
): Promise<DesignCheck> {
  const bin = opts.bin ?? CAD_CHECK;
  if (!existsSync(bin)) {
    return {
      ran: false,
      text: "Design check: not installed on this machine, so the model was not measured for thin walls, overhangs, floating parts or tipping (skills/printing/scripts/cad-setup.sh sets it up).",
      ...NOT_RUN,
    };
  }
  mkdirSync(outDir, { recursive: true });
  let out = "";
  const limit = opts.timeoutMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn(
      [bin, file, "--out", outDir, ...(opts.plate ? ["--plate", String(opts.plate)] : [])],
      { stdout: "pipe", stderr: "pipe" },
    );
    const answer = (async () => {
      const said = await new Response(proc.stdout).text();
      const code = await proc.exited;
      if (said.trim()) return said;
      const err = (await new Response(proc.stderr).text()).trim().split("\n").at(-1) ?? "";
      throw new Error(err || `it exited with ${code} and said nothing`);
    })();
    // Not waited for past the limit: a child of the checker can hold its
    // output open long after the checker itself has been killed.
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        proc.kill(9);
        reject(new Error(`it took more than ${Math.round(limit / 1000)} s`));
      }, limit);
    });
    answer.catch(() => {});
    out = await Promise.race([answer, tooSlow]);
  } catch (e) {
    return {
      ran: false,
      text: `Design check: could not run (${(e as Error).message.slice(0, 200)}). The model was not measured.`,
      ...NOT_RUN,
    };
  } finally {
    clearTimeout(timer);
  }
  return readDesignCheck(out, outDir);
}

/** The checker's summary, cut down to what needs a decision. */
export function readDesignCheck(out: string, outDir: string): DesignCheck {
  const lines = out.split("\n");
  const head = lines.find((l) => l.startsWith("cad_check:")) ?? "";
  const count = (word: string) => Number(head.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
  const fail = count("fail");
  const warn = count("warn");
  const pass = count("pass");
  if (!head) {
    return {
      ran: false,
      text: `Design check: its answer could not be read (${lines[0]?.slice(0, 120) ?? "nothing"}). The model was not measured.`,
      ...NOT_RUN,
    };
  }
  const views = join(outDir, "views.png");
  const flagsPath = join(outDir, "flags.png");
  const seen = existsSync(views) ? ` The model from six sides: ${views}` : "";
  if (fail + warn === 0) {
    return {
      ran: true,
      text: `Design check: all ${pass} checks pass (closed, standing on the plate, walls, overhangs, bridges, fine detail, colors).${seen}`,
      flags: null,
      fail,
      warn,
    };
  }
  const flagged = lines
    .map((l) => l.trim())
    .filter((l) => l.startsWith("FAIL") || l.startsWith("WARN"));
  const flags = existsSync(flagsPath) ? flagsPath : null;
  return {
    ran: true,
    text: [
      `Design check: ${fail} FAIL, ${warn} WARN, ${pass} pass.`,
      ...flagged.map((l) => `  ${l}`),
      `${fail ? "A FAIL will not print as drawn: change the design before anyone is shown this slice. " : ""}A WARN is a decision: a setting (supports, a brim), a thicker wall, or something to tell the person if it will show.${flags ? " The flagged places are marked in the picture below." : ""}${seen}`,
    ].join("\n"),
    flags,
    fail,
    warn,
  };
}
