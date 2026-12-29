import type { ReactNode } from "react";
import { reopen, useLastClosed } from "../state/closing";
import { useSession } from "../state/session";

/** A word at the top of the page that goes by itself. It floats, so nothing moves as it comes and goes. */
export function Notices() {
  const { closed, error } = useLastClosed();
  const status = useStatus();
  if (error) return <Notice>{error}</Notice>;
  if (closed) {
    return (
      <Notice key={closed.title}>
        <span className="truncate">Closed {closed.title}</span>
        <button type="button" onClick={() => void reopen(closed.what)}>
          Undo
        </button>
      </Notice>
    );
  }
  return status ? <Notice late>{status}</Notice> : null;
}

/** What is not there, if something is not. */
function useStatus(): string | null {
  const connected = useSession((s) => s.connected);
  const up = useSession((s) => s.up);
  if (!connected) return "Reconnecting";
  return up ? null : "Edmund is away for a moment. What you write is sent when he is back.";
}

/** `late`: it is only said when it lasts. */
function Notice({ late, children }: { late?: boolean; children: ReactNode }) {
  return (
    <output className="notice arrive" data-late={late || undefined}>
      <span>{children}</span>
    </output>
  );
}
