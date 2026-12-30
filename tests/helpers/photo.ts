import { spawnSync } from "node:child_process";
import sharp from "sharp";

/** CI's Macs have none. A test that cuts a picture is skipped there, and only that one. */
export const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** A picture of this size to work from, made without ffmpeg. Its name says the kind. */
export async function samplePhoto(path: string, width: number, height: number): Promise<string> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#f4c542"/><stop offset="1" stop-color="#1f4e79"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="50%" cy="50%" r="20%" fill="#b03a2e"/>
  </svg>`;
  const image = sharp(Buffer.from(svg));
  await (path.endsWith(".png") ? image.png() : image.jpeg({ quality: 100 })).toFile(path);
  return path;
}
