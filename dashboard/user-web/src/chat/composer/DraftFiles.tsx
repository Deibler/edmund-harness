import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import { fmtBytes } from "@/lib/format";
import { FileTextIcon, XIcon } from "lucide-react";
import { type DraftFile, useDraft } from "../state/draft";
import { removeFile } from "../state/draft-files";
import { useTaskId } from "../state/in-task";

/** The files going with the message being written. */
export function DraftFiles() {
  const files = useDraft((d) => d.files);
  if (files.length === 0) return null;
  return (
    <AttachmentGroup className="w-full px-3 pt-3 pb-0">
      {files.map((f) => (
        <DraftCard key={f.key} draft={f} />
      ))}
    </AttachmentGroup>
  );
}

function DraftCard({ draft: { key, file, part, id, error } }: { draft: DraftFile }) {
  const task = useTaskId();
  const state = error ? "error" : id ? "done" : "uploading";
  return (
    <Attachment state={state} size="sm" className="arrive max-w-60 bg-background">
      <AttachmentMedia variant={file.kind === "image" ? "image" : "icon"}>
        {file.kind === "image" && file.url ? <img src={file.url} alt="" /> : <FileTextIcon />}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{file.name}</AttachmentTitle>
        <AttachmentDescription className="tnum">
          {error ?? (id ? fmtBytes(file.bytes ?? 0) : `${Math.floor(part * 100)}%`)}
        </AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction
          className="pointer-coarse:size-9"
          aria-label={`Remove ${file.name}`}
          onClick={() => removeFile(task, key)}
        >
          <XIcon />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  );
}
