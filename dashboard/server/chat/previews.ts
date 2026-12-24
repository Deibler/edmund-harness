import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { extname, join } from "node:path";
import {
  type Picture,
  isSafeToUnpack,
  measurePicture,
  runShutIn,
} from "../../../src/media/picture-guard.ts";
import { previewFolder } from "../../../src/webchat/files.ts";
import { FileRoom } from "./file-room.ts";
import { Turns } from "./turns.ts";

/**
 * Lighter copies of files, made once and kept: a phone photo is several
 * megabytes and the thread shows it three inches wide, and most browsers
 * cannot open what an iPhone takes or records (HEIC, CAF).
 */

export type PreviewSize = "small" | "large";
const PIXELS: Record<PreviewSize, number> = { small: 480, large: 1600 };

/** Already light enough to send as it is. */
const LIGHT_BYTES = 250_000;
/** Conversions at once: this machine is also running Edmund. */
const AT_ONCE = 2;
/** The most one can come to: 1600 by 1600, four bytes each, that no format makes smaller. */
const ROOM_FOR_ONE = 10 * 1024 ** 2;

/** Drawn as a picture whatever they weigh. Of a PDF, that is its first page. */
const NOT_A_PICTURE_YET = new Set([".heic", ".heif", ".tif", ".tiff", ".bmp", ".pdf"]);
const TO_JPEG = new Set([".jpg", ".jpeg", ...NOT_A_PICTURE_YET]);

type Plan = { ext: string; picture: boolean };

function planFor(path: string, bytes: number): Plan | null {
  const ext = extname(path).toLowerCase();
  if (ext === ".caf" || ext === ".amr") return { ext: ".m4a", picture: false };
  // A PNG stays one: a cut-out or a sticker needs its transparency.
  const png = ext === ".png";
  if (!png && !TO_JPEG.has(ext)) return null;
  if (!NOT_A_PICTURE_YET.has(ext) && bytes <= LIGHT_BYTES) return null;
  return { ext: png ? ".png" : ".jpg", picture: true };
}

export class Previews {
  /** Shared with the uploads: a copy made here takes the same room. */
  readonly room: FileRoom;
  private readonly turns = new Turns(AT_ONCE);

  constructor(private readonly dataDir: string) {
    this.room = new FileRoom(dataDir);
    removeOldPreviews(join(dataDir, "webchat", "previews"));
  }

  /** The lighter copy's path, or the file's own when it needs none or cannot be made. */
  async of(sessionKey: string, path: string, size: PreviewSize): Promise<string> {
    const { mtimeMs, size: bytes } = statSync(path);
    const plan = planFor(path, bytes);
    if (!plan) return path;
    const key = createHash("sha256")
      .update([path, mtimeMs, bytes, size].join("\n"))
      .digest("hex")
      .slice(0, 40);
    const out = join(previewFolder(this.dataDir, sessionKey), `${key}${plan.ext}`);
    if (existsSync(out)) return out;
    const make = () => this.make(sessionKey, plan, { path, bytes }, out, PIXELS[size]);
    return (await this.turns.run(sessionKey, out, make)) ?? path;
  }

  private async make(
    sessionKey: string,
    plan: Plan,
    from: { path: string; bytes: number },
    out: string,
    pixels: number,
  ): Promise<string | null> {
    // Read from the file's header, before anything unpacks it.
    const picture = plan.picture ? await measurePicture(from.path) : null;
    if (plan.picture && !(picture && isSafeToUnpack(from.path, picture))) return null;
    const settle = this.room.take(sessionKey, Math.max(ROOM_FOR_ONE, from.bytes));
    if (!settle) return null;
    // Written beside the final name and moved, so a half-made copy is never served.
    const part = out.replace(plan.ext, `.part${plan.ext}`);
    let kept = 0;
    try {
      mkdirSync(previewFolder(this.dataDir, sessionKey), { recursive: true, mode: 0o700 });
      const [program, args] = picture
        ? drawing(picture, from.path, part, pixels)
        : ["/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", from.path, part]];
      const { code } = await runShutIn(program, args, { from: from.path, to: part });
      const made = code === 0 ? (statSync(part, { throwIfNoEntry: false })?.size ?? 0) : 0;
      // A browser can show the original of these, so a heavier copy is of no use.
      const showsItself = !NOT_A_PICTURE_YET.has(extname(from.path).toLowerCase());
      if (made === 0 || (plan.picture && showsItself && made >= from.bytes)) return null;
      renameSync(part, out);
      kept = made;
      return out;
    } catch {
      // Erased while it was being made: there is nowhere to put it.
      return null;
    } finally {
      rmSync(part, { force: true });
      settle(kept);
    }
  }
}

function drawing(p: Picture, from: string, to: string, pixels: number): [string, string[]] {
  // A page is drawn at the size asked for. A picture is only ever made smaller.
  const resize = p.format === "pdf" || Math.max(p.width, p.height) > pixels;
  const png = extname(to) === ".png";
  return [
    "/usr/bin/sips",
    [
      ...(resize ? ["-Z", String(pixels)] : []),
      ...["-s", "format", png ? "png" : "jpeg"],
      ...(png ? [] : ["-s", "formatOptions", "80"]),
      ...[from, "--out", to],
    ],
  ];
}

/** Until 2026-12-23 everybody's were in one folder, where an erase did not reach them. */
function removeOldPreviews(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (/^[0-9a-f]{40}(\.part)?\.(jpg|png|m4a)$/.test(name))
      rmSync(join(dir, name), { force: true });
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}
