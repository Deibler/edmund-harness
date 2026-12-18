import {
  constants,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { log, snippet } from "../util/log.ts";

export type TurnSend = { atMs: number; text: string };

// Log the operation without copying a private message or a parse error
// containing its text into the logs.
function receiptError(operation: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "ENOENT") log.warn("send", "turn receipt unavailable", { operation, code });
}

/** Only at boot, after any abandoned model workers are gone. */
export function clearAbandonedTurnSends(dataDir: string): void {
  const dir = join(dataDir, "run", "turn-sends");
  try {
    for (const name of readdirSync(dir)) {
      if (/^[a-f0-9]{64}\.jsonl$/.test(name)) unlinkSync(join(dir, name));
    }
  } catch (error) {
    receiptError("clear at boot", error);
  }
}

// send_message runs in a different process, sometimes a warm one. The
// conversation lock covers all passes of a single inbound batch. Give that
// batch a private scratch file and remove it even on an aborted turn.
function pathFor(dataDir: string, session: string): string {
  const key = new Bun.CryptoHasher("sha256").update(session).digest("hex");
  return join(dataDir, "run", "turn-sends", `${key}.jsonl`);
}

export function openTurnSends(dataDir: string, session: string) {
  const path = pathFor(dataDir, session);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Truncate anything left behind by a daemon crash.
    closeSync(openSync(path, "w", 0o600));
  } catch (error) {
    receiptError("open", error);
    return undefined;
  }
  return {
    read(): TurnSend[] {
      const sent: TurnSend[] = [];
      try {
        for (const line of readFileSync(path, "utf8").split("\n")) {
          if (!line) continue;
          const row = JSON.parse(line);
          if (Number.isFinite(row?.atMs) && typeof row.text === "string") sent.push(row);
        }
      } catch (error) {
        // A broken last line must not lose the reply or earlier sends.
        receiptError("read", error);
      }
      return sent;
    },
    close() {
      try {
        unlinkSync(path);
      } catch (error) {
        receiptError("close", error);
      }
    },
  };
}

/** After a successful same-chat send only. Never create a file for a
 * scheduled job or fail a tool call after its text has already gone out. */
export function recordTurnSend(dataDir: string, session: string, send: TurnSend): void {
  try {
    const fd = openSync(pathFor(dataDir, session), constants.O_WRONLY | constants.O_APPEND);
    try {
      const receipt = { atMs: send.atMs, text: snippet(send.text, 1200) };
      writeSync(fd, `${JSON.stringify(receipt)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // No file is expected outside a turn with follow-up folding enabled.
    receiptError("append", error);
  }
}
