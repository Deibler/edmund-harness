import { Liquid, type LiquidHandle } from "@/components/Liquid";
import { Silk } from "@/components/Silk";
import { Wordmark } from "@/components/Wordmark";
import { ArrowRightIcon } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { invitedAs, signIn } from "../state/actions";
import type { ApiError } from "../state/api";
import { place } from "../state/place";
import { start } from "../state/session";
import { dropTicket, heldTicket } from "../state/ticket";
import { keepWanted, openWanted } from "../state/wanted";
import { CODE_LENGTH, CodeField } from "./CodeField";
import { invitation } from "./invitation";

const NOTE = "sign-in-note";

/** The way in: press to open the invitation in the address, or type the code. */
export function SignIn() {
  const [ticket, setTicket] = useState(heldTicket);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  /** The question whose conversation it is went unanswered. */
  const [unanswered, setUnanswered] = useState(false);
  const glass = useRef<LiquidHandle>(null);

  const invited = ticket ? invitation(hint, unanswered, place.get().page === "job") : null;
  const waiting = busy || invited?.press === null;
  const refuse = (why: string) => {
    setError(why);
    glass.current?.stir();
  };
  const letGo = () => {
    dropTicket();
    setTicket(null);
  };
  const ask = () => {
    if (!ticket) return;
    setUnanswered(false);
    setError(null);
    invitedAs(ticket).then(
      (found) => setHint(found.hint),
      ({ status, message }: ApiError) => {
        if (status === 403) letGo();
        else setUnanswered(true);
        refuse(message);
      },
    );
  };
  useEffect(ask, []);
  useEffect(keepWanted, []);
  const type = (next: string) => {
    if (next.length > code.length) glass.current?.touch((next.length - 0.5) / CODE_LENGTH);
    setCode(next);
    setError(null);
  };
  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (waiting) return;
    if (invited?.press === "ask") return ask();
    if (!ticket && code.length < CODE_LENGTH) {
      return refuse(
        code
          ? "That code is missing a few letters. It has nine."
          : "Type the code first. It has nine letters and numbers.",
      );
    }
    setBusy(true);
    setError(null);
    try {
      await signIn(ticket ? { ticket } : { code });
      dropTicket();
      await intoTheConversation();
    } catch (err) {
      const { status, message } = err as ApiError;
      // It works once, so asking again with the same one cannot help.
      if (status === 403) letGo();
      refuse(message);
    }
    setBusy(false);
  };

  const ready = invited ? invited.press === "open" : code.length === CODE_LENGTH && !error;
  const [line, note] = invited
    ? [invited.line, "You stay signed in here until you sign out."]
    : ["Type the code Edmund texted you.", "No code yet? Text Edmund and ask for the website."];

  return (
    <>
      <Silk />
      <main className="sign-in">
        <Wordmark size="lg" className="arrive absolute top-6 right-6 sm:top-9 sm:right-10" />
        <form onSubmit={open} className="rise">
          <h1>Pick up where you left off</h1>
          <p className="sign-in-line wrap-anywhere">{line}</p>
          {/* A refused code empties the drop again. */}
          <Liquid
            ref={glass}
            fill={error ? 0 : code.length / CODE_LENGTH}
            className="sign-in-glass"
          >
            {ticket ? null : (
              <CodeField value={code} invalid={error !== null} describedBy={NOTE} onChange={type} />
            )}
            <button
              type="submit"
              data-drop
              className="glass-button"
              data-ready={ready || undefined}
              aria-label={ticket ? undefined : "Open"}
              aria-busy={waiting}
            >
              {invited?.label}
              {waiting ? <span className="spinner" /> : <ArrowRightIcon />}
            </button>
          </Liquid>
          <p id={NOTE} role={error ? "alert" : undefined} className="sign-in-note">
            <span key={error ?? note} data-error={error !== null || undefined} className="arrive">
              {error ?? note}
            </span>
          </p>
        </form>
      </main>
    </>
  );
}

/** Let one page fade into the other, where the browser can. */
async function intoTheConversation(): Promise<void> {
  openWanted();
  const open = () => start(true);
  if (!document.startViewTransition) return open();
  await document.startViewTransition(open).updateCallbackDone;
}
