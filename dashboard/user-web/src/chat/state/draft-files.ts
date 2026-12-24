import { fmtBytes } from "@/lib/format";
import type { ChatFile, ChatFileKind, Uploaded } from "@api/chat/types";
import { upload } from "./api";
import { type DraftFile, change, draftFor } from "./draft";
import { session } from "./session";

/** The files going with a message. They go up while it is still being written. */

const FILES_AT_ONCE = 10;
/** Shown from this browser while they go up; other kinds only by name. */
const SHOWABLE = /^image\/(png|jpeg|gif|webp)$|^video\/mp4$/;

function described(file: File): ChatFile {
  const showable = SHOWABLE.test(file.type);
  return {
    name: file.name || "Pasted image.png",
    kind: showable ? (file.type.split("/")[0] as ChatFileKind) : "file",
    mime: file.type,
    bytes: file.size,
    url: showable ? URL.createObjectURL(file) : null,
  };
}

const changeFile = (task: string | null, key: string, to: Partial<DraftFile>) =>
  change(task, (d) => ({ files: d.files.map((f) => (f.key === key ? { ...f, ...to } : f)) }));

export function addFiles(task: string | null, files: Iterable<File>): void {
  const { uploadBytes } = session.get().limits;
  const room = FILES_AT_ONCE - draftFor(task).files.length;
  const all = [...files];
  const fits = all.filter((f) => f.size <= uploadBytes);
  const notice =
    fits.length < all.length
      ? `Files can be up to ${fmtBytes(uploadBytes)}.`
      : fits.length > room
        ? `Up to ${FILES_AT_ONCE} files can go with one message.`
        : null;
  change(task, () => ({ notice }));
  for (const file of fits.slice(0, room)) void start(task, file);
}

async function start(task: string | null, file: File): Promise<void> {
  const key = crypto.randomUUID();
  const cancel = new AbortController();
  const added = { key, file: described(file), part: 0, id: null, error: null, cancel };
  const to = (now: Partial<DraftFile>) => changeFile(task, key, now);
  change(task, (d) => ({ files: [...d.files, added] }));
  try {
    const done = await upload<Uploaded>(file, (part) => to({ part }), cancel.signal);
    to({ id: done.id, part: 1 });
  } catch (err) {
    to({ error: (err as Error).message });
  }
}

export function removeFile(task: string | null, key: string): void {
  const file = draftFor(task).files.find((f) => f.key === key);
  file?.cancel.abort();
  if (file?.file.url) URL.revokeObjectURL(file.file.url);
  change(task, (d) => ({ files: d.files.filter((f) => f.key !== key), notice: null }));
}
