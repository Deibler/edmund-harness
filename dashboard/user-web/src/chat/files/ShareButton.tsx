import { Button } from "@/components/ui/button";
import { ShareIcon } from "lucide-react";
import { useRef, useState } from "react";
import { DownloadButton } from "./DownloadButton";
import { downloadUrl } from "./file";

const canShare = typeof navigator.canShare === "function";
const SAID = {
  idle: "Save or share",
  getting: "Getting it ready",
  ready: "Ready. Press again",
  failed: "Could not get it. Try again",
};

/**
 * A phone's own way to keep a file: its sheet with Save Image, Save to Files,
 * Mail and the rest. Where the browser has none, it is a download.
 */
export function ShareButton({ file }: { file: { name: string; url: string } }) {
  const [state, setState] = useState<keyof typeof SAID>("idle");
  const held = useRef<File>(null);
  if (!canShare) return <DownloadButton words variant="default" file={file} />;

  const press = async () => {
    setState("getting");
    try {
      held.current ??= await fetched(file);
    } catch {
      return setState("failed");
    }
    const data = { files: [held.current] };
    if (!navigator.canShare(data)) {
      // A kind the phone's sheet does not take.
      location.assign(downloadUrl(file.url));
      return setState("idle");
    }
    try {
      await navigator.share(data);
      setState("idle");
    } catch (err) {
      // Fetching took longer than a press is good for. The file is here now.
      setState((err as Error).name === "NotAllowedError" ? "ready" : "idle");
    }
  };
  return (
    <Button onClick={() => void press()} aria-busy={state === "getting"}>
      {state === "getting" ? <span className="spinner" /> : <ShareIcon />}
      <span aria-live="polite">{SAID[state]}</span>
    </Button>
  );
}

async function fetched({ name, url }: { name: string; url: string }): Promise<File> {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${answer.status}`);
  const blob = await answer.blob();
  return new File([blob], name, { type: blob.type });
}
