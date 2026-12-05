import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import type { BnCheck } from "@api/types";
import { useEffect, useState } from "react";
import { useAsk, useBrownNoseDetail, useForce } from "./useBrownNose";

const NUDGE_MAX = 1000;

const EFFECT: Record<BnCheck["effect"], { word: string; className: string }> = {
  blocks: { word: "Stops it", className: "text-danger" },
  waits: { word: "It waits", className: "text-warn" },
  overridden: { word: "Skipped", className: "text-accent" },
  replaces: { word: "Replaced", className: "text-accent" },
};

/**
 * Force a brownnose on one chat. The ghost does everything it does on a
 * look of its own; the only thing forced is the answer. Before the button
 * is pressed the dialog says what this will run into on this chat: what
 * stops it, what it waits for, which pacing rules it skips.
 */
export function ForceDialog({
  sessionKey,
  label,
  onClose,
}: {
  /** The chat to force; null keeps the dialog closed. */
  sessionKey: string | null;
  label: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const detail = useBrownNoseDetail(sessionKey);
  const force = useForce();
  const ask = useAsk();
  const [nudge, setNudge] = useState("");
  const [when, setWhen] = useState<"now" | "ghost">("now");
  const [error, setError] = useState<string | null>(null);

  // A fresh dialog for each chat.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the chat changes
  useEffect(() => {
    setNudge("");
    setWhen("now");
    setError(null);
  }, [sessionKey]);

  const checks = detail.data?.sessionKey === sessionKey ? detail.data.checks : null;
  const blocked = checks?.some((c) => c.effect === "blocks") ?? false;
  const busy = force.isPending || ask.isPending;

  const started = (title: string, description: string) => {
    toast.push({ tone: "ok", title, description });
    onClose();
  };
  const failed = (e: unknown) => setError((e as Error).message);

  const runForce = () => {
    if (!sessionKey) return;
    setError(null);
    force.mutate(
      { sessionKey, nudge: nudge.trim() || undefined, when },
      {
        onSuccess: () =>
          started(
            "The ghost is on it",
            `Preparing a message for ${label}. Progress shows at the top of the page.`,
          ),
        onError: failed,
      },
    );
  };

  const runAsk = () => {
    if (!sessionKey) return;
    setError(null);
    ask.mutate(sessionKey, {
      onSuccess: () =>
        started("The ghost is looking", `It will decide for itself whether to message ${label}.`),
      onError: failed,
    });
  };

  return (
    <Dialog
      open={sessionKey !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`Force a brownnose: ${label}`}
      description="The ghost reads the chat and prepares a message the way it always does, and the main model writes it. The only difference is that the answer is yes."
      className="max-w-xl"
      footer={
        <>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={runAsk}
            title="The ghost looks now and decides for itself. It may say no."
            className="mr-auto"
          >
            Just ask the ghost
          </Button>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || blocked || !checks} onClick={runForce}>
            {force.isPending ? "Starting" : "Force brownnose"}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div>
          <label htmlFor="bn-nudge" className="block text-sm font-medium text-fg">
            Nudge <span className="font-normal text-muted">(optional)</span>
          </label>
          <textarea
            id="bn-nudge"
            value={nudge}
            maxLength={NUDGE_MAX}
            onChange={(e) => setNudge(e.target.value)}
            rows={3}
            placeholder="What should it be about? Leave this empty and the ghost picks."
            className="mt-1.5 w-full bg-bg border border-border rounded-md px-3 py-2 text-sm text-fg placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent focus:border-transparent resize-y"
          />
          <div className="mt-1 flex justify-between gap-3 text-xs text-muted">
            <span>
              A steer for the ghost and the main model, in your words. Nothing in the message says
              you asked.
            </span>
            <span className="tabular-nums shrink-0">
              {nudge.length} / {NUDGE_MAX}
            </span>
          </div>
        </div>

        <fieldset>
          <legend className="text-sm font-medium text-fg">When</legend>
          <div className="mt-1.5 grid sm:grid-cols-2 gap-2">
            <WhenOption
              checked={when === "now"}
              onSelect={() => setWhen("now")}
              title="Right away"
              text="As soon as the brief is ready, usually a minute or two."
            />
            <WhenOption
              checked={when === "ghost"}
              onSelect={() => setWhen("ghost")}
              title="When the ghost picks"
              text="It chooses the moment, as it does on its own."
            />
          </div>
        </fieldset>

        <div>
          <div className="text-sm font-medium text-fg">What this runs into on this chat</div>
          <div className="mt-1.5 text-sm">
            {!checks ? (
              <div className="text-muted">Checking</div>
            ) : checks.length === 0 ? (
              <div className="text-muted">Nothing is in the way.</div>
            ) : (
              <ul className="space-y-1.5">
                {checks.map((c) => (
                  <li key={c.rule} className="flex gap-2">
                    <span className={cn("shrink-0 w-20 font-medium", EFFECT[c.effect].className)}>
                      {EFFECT[c.effect].word}
                    </span>
                    <span className="text-fg/90">{c.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {error ? (
          <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

function WhenOption({
  checked,
  onSelect,
  title,
  text,
}: { checked: boolean; onSelect: () => void; title: string; text: string }) {
  return (
    <label
      className={cn(
        "flex gap-2.5 rounded-lg border px-3 py-2 cursor-pointer transition-colors",
        checked ? "border-accent bg-accent/10" : "border-border hover:border-muted",
      )}
    >
      <input
        type="radio"
        name="bn-when"
        checked={checked}
        onChange={onSelect}
        className="mt-1 accent-[rgb(var(--accent))]"
      />
      <span>
        <span className="block text-sm font-medium text-fg">{title}</span>
        <span className="block text-xs text-muted">{text}</span>
      </span>
    </label>
  );
}
