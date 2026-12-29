import { statfsSync } from "node:fs";
import { type Kept, filesKept, folderName, tidyFiles } from "../../../src/webchat/files.ts";

/**
 * How much of this Mac's disk the website may take.
 *
 * Room is put aside before a file is written, so that thirty uploads begun at
 * once cannot each find the same last gigabyte free. What is already there is
 * counted now and then and added to in between: counting walks every folder.
 */

const GB = 1024 ** 3;
export const ROOM = {
  /** What one conversation may keep: its own uploads, what Edmund sent, and the previews. */
  conversation: 4 * GB,
  files: 5_000,
  /** All of them together. */
  everyone: 12 * GB,
  /** Never the last of the disk: Edmund and Messages stop when it is full. */
  leftFree: 5 * GB,
};

const COUNT_AGAIN_MS = 10 * 60_000;
/** Sooner than that before saying no: something may have been erased since. */
const BEFORE_NO_MS = 30_000;
const TIDY_AGAIN_MS = 60 * 60_000;

type Held = { folder: string; bytes: number };

export class FileRoom {
  private kept = new Map<string, Kept>();
  private countedAt = 0;
  private readonly held = new Set<Held>();
  private readonly tidiedAt = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    private readonly room = ROOM,
  ) {}

  /**
   * Put room aside for a file about to be written. Null when there is none;
   * otherwise a function to call once with the bytes written, 0 for none.
   */
  take(sessionKey: string, bytes: number): ((written: number) => void) | null {
    const folder = folderName(sessionKey);
    if (Date.now() - this.countedAt > COUNT_AGAIN_MS) this.count();
    if (!this.fits(folder, bytes)) {
      if (Date.now() - this.countedAt < BEFORE_NO_MS) return null;
      this.count();
      if (!this.fits(folder, bytes)) return null;
    }
    const held = { folder, bytes };
    this.held.add(held);
    return (written) => {
      this.held.delete(held);
      if (written === 0) return;
      const now = this.kept.get(folder) ?? { bytes: 0, files: 0 };
      this.kept.set(folder, { bytes: now.bytes + written, files: now.files + 1 });
    };
  }

  /** Remove the uploads nobody sent, once an hour at most. */
  tidy(sessionKey: string, sent: () => ReadonlySet<string>): void {
    if (Date.now() - (this.tidiedAt.get(sessionKey) ?? 0) < TIDY_AGAIN_MS) return;
    this.tidiedAt.set(sessionKey, Date.now());
    if (tidyFiles(this.dataDir, sessionKey, sent()) > 0) this.countedAt = 0;
  }

  private count(): void {
    this.kept = filesKept(this.dataDir);
    this.countedAt = Date.now();
  }

  private fits(folder: string, bytes: number): boolean {
    const held = [...this.held];
    const mine = held.filter((h) => h.folder === folder);
    const sum = (of: { bytes: number }[]) => of.reduce((all, { bytes: b }) => all + b, 0);
    const kept = this.kept.get(folder) ?? { bytes: 0, files: 0 };
    const disk = statfsSync(this.dataDir);
    return (
      kept.bytes + sum(mine) + bytes <= this.room.conversation &&
      kept.files + mine.length < this.room.files &&
      sum([...this.kept.values()]) + sum(held) + bytes <= this.room.everyone &&
      disk.bavail * disk.bsize - sum(held) - bytes >= this.room.leftFree
    );
  }
}
