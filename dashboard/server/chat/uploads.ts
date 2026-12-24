import { rmSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { newFileSlot, slotId } from "../../../src/webchat/files.ts";
import type { Uploaded } from "./types.ts";

/** Take a file from the browser, writing it out as it arrives and stopping at the limit. */
export async function receiveUpload(
  body: ReadableStream<Uint8Array>,
  to: { dataDir: string; sessionKey: string; name: string; maxBytes: number },
): Promise<Uploaded | null> {
  const path = newFileSlot(to.dataDir, to.sessionKey, to.name);
  const writer = Bun.file(path).writer();
  let bytes = 0;
  let whole = false;
  try {
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > to.maxBytes) return null;
      // Awaited, or a full disk is a rejection nobody catches, which ends the process.
      await writer.write(chunk);
      await writer.flush();
    }
    await writer.end();
    whole = true;
    return { id: slotId(path), name: basename(path), bytes: statSync(path).size };
  } finally {
    if (!whole) {
      try {
        await writer.end();
      } catch {
        // The disk that was full is still full. What came of it is removed below.
      }
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
}
