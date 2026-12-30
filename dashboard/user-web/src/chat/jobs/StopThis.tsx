import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { JobHelper, JobPage } from "@api/chat/types";
import { useState } from "react";
import { type ApiError, post } from "../state/api";

/** Stops the job, or the one helper that is looked at. Asked once more first: it cannot be undone from here. */
export function StopThis({
  job,
  helper,
  onStopped,
}: { job: JobPage; helper: JobHelper | undefined; onStopped: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const what = helper ? helper.name : "this job";
  const stop = async () => {
    setBusy(true);
    try {
      await post(`/jobs/${job.id}/stop`, helper ? { helper: helper.id } : {});
      setOpen(false);
      onStopped();
    } catch (err) {
      setFailed((err as ApiError).message);
    }
    setBusy(false);
  };
  const turn = (to: boolean) => {
    setFailed(null);
    setOpen(to);
  };
  return (
    <AlertDialog open={open} onOpenChange={turn}>
      <AlertDialogTrigger
        render={
          <Button variant="outline" size="lg" className="max-w-[45%] shrink rounded-full px-4" />
        }
      >
        <span className="truncate">{helper ? `Stop ${helper.name}` : "Stop"}</span>
      </AlertDialogTrigger>
      <AlertDialogContent className="bg-card">
        <AlertDialogHeader>
          <AlertDialogTitle className="font-heading text-xl">Stop {what}?</AlertDialogTitle>
          <AlertDialogDescription className="text-[15px] leading-relaxed">
            {helper
              ? "The others go on. Edmund is told, and what it did so far is kept."
              : "Everyone on it stops. Edmund is told, and what they did so far is kept."}
          </AlertDialogDescription>
          {failed ? <p className="text-sm text-destructive">{failed}</p> : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="h-11 sm:h-10">Keep going</AlertDialogCancel>
          <AlertDialogAction className="h-11 sm:h-10" disabled={busy} onClick={stop}>
            Stop {what}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
