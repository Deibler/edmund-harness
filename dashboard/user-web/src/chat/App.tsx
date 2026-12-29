import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useState } from "react";
import { Caught } from "./Caught";
import { Cover } from "./cover/Cover";
import { Shell } from "./shell/Shell";
import { SignIn } from "./signin/SignIn";
import { useCovered } from "./state/cover";
import { start, useSession, wasSignedIn } from "./state/session";

export function App() {
  const covered = useCovered();
  return (
    <TooltipProvider delay={400}>
      <div className={covered ? "invisible" : "contents"} inert={covered}>
        <Caught>
          <Phase />
        </Caught>
      </div>
      {covered ? <Cover /> : null}
    </TooltipProvider>
  );
}

function Phase() {
  const phase = useSession((s) => s.phase);
  const [known] = useState(wasSignedIn);
  switch (phase) {
    case "ready":
      return <Shell />;
    case "signed-out":
      return <SignIn />;
    case "loading":
      return known ? (
        <Shell />
      ) : (
        <Centered>
          {/* Seen only when it takes a while. */}
          <span className="spinner arrive [animation-delay:0s,400ms]" />
        </Centered>
      );
    case "unreachable":
      return (
        <Centered>
          <p className="text-muted-foreground">The site cannot be reached right now.</p>
          <Button variant="outline" size="lg" onClick={() => void start()}>
            Try again
          </Button>
        </Centered>
      );
  }
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="fixed inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center">
      {children}
    </main>
  );
}
