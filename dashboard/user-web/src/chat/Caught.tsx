import { Button } from "@/components/ui/button";
import { Component, type ReactNode } from "react";

/** If a part of the page breaks, show something else or say so and offer the way back; never a blank page. */
export class Caught extends Component<
  { children: ReactNode; instead?: ReactNode },
  { broke: boolean }
> {
  state = { broke: false };

  static getDerivedStateFromError() {
    return { broke: true };
  }

  render() {
    if (!this.state.broke) return this.props.children;
    if (this.props.instead) return this.props.instead;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-muted-foreground">Something on this page stopped working.</p>
        <Button variant="outline" size="lg" onClick={() => location.reload()}>
          Load it again
        </Button>
      </div>
    );
  }
}
