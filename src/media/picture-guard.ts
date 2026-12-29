import { realpathSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { type CommandResult, runCommand, withCpuLimit } from "../util/run-command.ts";

/**
 * Opening a picture or a recording that somebody sent.
 *
 * `sips` goes by what is in a file and not by its name, and reads about
 * seventy formats, so whoever sends one picks which reader on this Mac opens
 * it and how much memory it takes. Two things stand in between: the program
 * runs shut in, and what the file claims to hold is read before it is unpacked.
 */

/** An ordinary one takes 20 to 200 ms (2026-12-23); a file can be made to take for ever. */
const TIMEOUT_MS = 8_000;

/**
 * It may read the one file and the system's own, and write the one result.
 * No network, no other program, nothing else of this person's. `sips` writes
 * under a name of its own in the temp folder first, and is four times slower
 * when it cannot look up file types (`lsd.mapdb`).
 *
 * A phone's photo is unpacked into shared picture memory (`IOSurface`). Without
 * it `sips` writes a grey picture and says it went well: for a quarter of an
 * hour every photo from an iPhone reached him that way (2026-12-23). The JPEG
 * and graphics hardware are asked for too, and are not needed.
 */
const SHUT_IN = `(version 1)
(deny default)
(import "system.sb")
(allow process-exec* (literal (param "PROGRAM")))
(allow file-read-metadata)
(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/Library") (literal (param "FROM")))
(allow file-read* file-write* (literal (param "TO"))
  (regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.?[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+-[0-9A-F]+(-[0-9A-Za-z]+)?$"))
(allow iokit-open-user-client (iokit-user-client-class "IOSurfaceRootUserClient"))
(allow mach-lookup (global-name "com.apple.lsd.mapdb") (global-name "com.apple.audio.AudioComponentRegistrar"))`;

/** Run a program on one file. Without the sandbox it does not run at all. */
export async function runShutIn(
  program: string,
  args: string[],
  file: { from: string; to?: string },
  timeoutMs = TIMEOUT_MS,
): Promise<CommandResult> {
  let from: string;
  let to = "/dev/null";
  try {
    // The sandbox goes by where a file really is: /var is a link to /private/var.
    from = realpathSync(file.from);
    if (file.to) to = join(realpathSync(dirname(file.to)), basename(file.to));
  } catch (err) {
    return { code: null, stdout: "", stderr: (err as Error).message, timedOut: false };
  }
  const params = { PROGRAM: program, FROM: from, TO: to };
  const command = [
    ...["/usr/bin/env", "-i", "/usr/bin/sandbox-exec"],
    ...Object.entries(params).flatMap(([name, value]) => ["-D", `${name}=${value}`]),
    ...["-p", SHUT_IN, program, ...args],
  ];
  return runCommand(withCpuLimit(command, timeoutMs / 1_000), { timeoutMs });
}

export type Picture = {
  width: number;
  height: number;
  format: string;
  bits: number;
  samples: number;
};
const ASKED = ["pixelWidth", "pixelHeight", "format", "bitsPerSample", "samplesPerPixel"];

/** What a picture says of itself, from its header; null when it cannot be read as one. */
export async function measurePicture(path: string): Promise<Picture | null> {
  const { code, stdout } = await runShutIn(
    "/usr/bin/sips",
    [...ASKED.flatMap((property) => ["-g", property]), path],
    { from: path },
  );
  // The path is printed first and can hold anything, "pixelWidth: 1" and line
  // breaks included. The answers are the last lines, one each.
  const lines = stdout.trimEnd().split("\n").slice(-ASKED.length);
  const said = new Map(lines.map((l) => l.trim().split(": ", 2) as [string, string]));
  if (code !== 0 || ASKED.some((property) => !said.has(property))) return null;
  const width = Number(said.get("pixelWidth"));
  const height = Number(said.get("pixelHeight"));
  if (!(width > 0 && height > 0)) return null;
  return {
    width,
    height,
    format: said.get("format") ?? "",
    // A PDF has neither: it is drawn at eight bits a colour.
    bits: Number(said.get("bitsPerSample")) || 8,
    samples: Number(said.get("samplesPerPixel")) || 4,
  };
}

/** A phone's 48 and its longest panorama, 63. About 4 bytes each once unpacked. */
const MAX_PIXELS = 64_000_000;

/** What people send, under whatever name: a .png that is a JPEG is an everyday thing. */
const EVERYDAY = new Set(["jpeg", "png", "gif", "webp", "heic", "heif", "avif", "bmp", "mpo"]);
/** Opened only under its own name. Every other format is not opened. */
const BY_NAME: Record<string, string> = { ".tif": "tiff", ".tiff": "tiff", ".pdf": "pdf" };

/** Whether a picture may be unpacked: a file of a few KB can claim any size. */
export function isSafeToUnpack(path: string, picture: Picture): boolean {
  const { width, height, format, bits, samples } = picture;
  if (!EVERYDAY.has(format) && BY_NAME[extname(path).toLowerCase()] !== format) return false;
  // Ten bits is a newer phone's photo. Deeper is a scan or made to be large, and
  // 32 takes twice its size again: 530 MB for 16 megapixels (2026-12-23).
  const depth = bits > 16 ? bits / 4 : bits > 10 ? bits / 8 : 1;
  return width * height * depth * Math.max(1, samples / 4) <= MAX_PIXELS;
}
