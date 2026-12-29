import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { isSafeToUnpack, measurePicture, runShutIn } from "./picture-guard.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".heic", ".webp", ".tiff"]);
const DEFAULT_MAX_DIM = 1800;
const DEFAULT_MAX_BYTES = 2_500_000; // ~2.5MB; iMessage over LTE hates >3MB

/**
 * Shrink oversized images before sending via iMessage. Uses macOS's built-in
 * `sips` (no sharp dep). Skipped for non-images and for files already within
 * both the pixel and byte thresholds.
 *
 * Returns the path to use for sending — the original if no resize needed,
 * or a new path in the resize cache.
 */
export async function maybeResizeImage(
  inputPath: string,
  maxDim = DEFAULT_MAX_DIM,
  maxBytes = DEFAULT_MAX_BYTES,
): Promise<string> {
  if (!isImage(inputPath) || !existsSync(inputPath)) return inputPath;
  const stat = statSync(inputPath);
  if (stat.size <= maxBytes) {
    // Quick check — if file is already small, don't even spawn sips to inspect dimensions.
    return inputPath;
  }

  const cacheDir = join(dirname(inputPath), ".resized");
  mkdirSync(cacheDir, { recursive: true });
  const out = join(cacheDir, `${basename(inputPath, extname(inputPath))}-${maxDim}.jpg`);
  // Older than the picture is a picture made before under the same name.
  const made = statSync(out, { throwIfNoEntry: false });
  if (made && made.size <= maxBytes && made.mtimeMs >= stat.mtimeMs) return out;

  // It may be one that somebody sent, passed on.
  const picture = await measurePicture(inputPath);
  if (!picture || !isSafeToUnpack(inputPath, picture)) return inputPath;
  const { code, stderr } = await runShutIn(
    "/usr/bin/sips",
    ["-Z", String(maxDim), "-s", "format", "jpeg", inputPath, "--out", out],
    { from: inputPath, to: out },
  );
  if (code === 0 && existsSync(out)) return out;
  console.warn(`[image-resize] ${basename(inputPath)}: sips exit ${code}: ${stderr.trim()}`);
  return inputPath;
}

function isImage(p: string): boolean {
  return IMAGE_EXTS.has(extname(p).toLowerCase());
}
