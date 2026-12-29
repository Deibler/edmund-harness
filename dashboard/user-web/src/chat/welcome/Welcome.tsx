import { Wordmark } from "@/components/Wordmark";
import { Button } from "@/components/ui/button";
import { useEffect, useRef, useState } from "react";
import { setWelcomed, useSession } from "../state/session";
import { show, ui, useUi } from "../state/ui";
import { Spotlight } from "./Spotlight";
import { STEPS } from "./steps";

/** The first visit: a greeting, then a short look around. Later, from the menu, just the look. */
export function Welcome() {
  const welcomed = useSession((s) => s.welcomed);
  const tour = useUi((s) => s.tour);
  const [step, setStep] = useState(0);
  if (!tour) return welcomed ? null : <Greeting />;
  const end = () => {
    ui.set({ tour: false });
    setStep(0);
    setWelcomed();
  };
  const next = () => (step + 1 < STEPS.length ? setStep(step + 1) : end());
  return (
    <Spotlight
      step={STEPS[step]!}
      count={`${step + 1} of ${STEPS.length}`}
      last={step + 1 === STEPS.length}
      onNext={next}
      onBack={step > 0 ? () => setStep(step - 1) : undefined}
      onEnd={end}
    />
  );
}

function Greeting() {
  const name = useSession((s) => s.name);
  const empty = useSession((s) => s.thread.messages.length === 0);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.focus();
  }, []);
  const look = () => {
    show("home");
    ui.set({ tour: true });
  };
  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      className="greeting"
      aria-labelledby="greeting"
      onCancel={setWelcomed}
    >
      <div className="rise">
        <Wordmark size="lg" className="mx-auto" />
        <h1 id="greeting">Good to see you, {name}</h1>
        <p>
          {empty
            ? "This is another place to talk to Edmund. It is the same Edmund you text."
            : "Your conversation with Edmund, with room to look around. Everything you have texted each other is already here."}
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Button size="lg" className="h-11 rounded-full px-6" onClick={look}>
            Show me around
          </Button>
          <Button
            size="lg"
            variant="ghost"
            className="h-11 rounded-full px-6"
            onClick={setWelcomed}
          >
            I'll find my way
          </Button>
        </div>
      </div>
    </dialog>
  );
}
