import { type Liquid as Handle, ROOM, startLiquid } from "@/lib/gl/liquid";
import { cn } from "@/lib/utils";
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useRef } from "react";

export type LiquidHandle = Pick<Handle, "touch" | "touchAt" | "stir">;

/**
 * Liquid glass behind the controls inside it: those marked `data-drop`. Of
 * more than two, the one marked "metal" is filled with it, and one marked
 * "clear" is only glass. Where it cannot be drawn they keep a plain look from
 * styles/liquid.css.
 */
export function Liquid({
  children,
  className,
  fill = 0,
  tour,
  ref,
}: {
  children: ReactNode;
  className?: string;
  /** How full the last of two drops is, from 0 to 1. */
  fill?: number;
  /** Its name for the look around (chat/welcome/steps.ts). */
  tour?: string;
  ref?: Ref<LiquidHandle>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const liquid = useRef<Handle>(null);

  useEffect(() => {
    const host = canvas.current?.closest<HTMLElement>(".liquid");
    if (!canvas.current || !host) return;
    liquid.current = startLiquid(canvas.current, host);
    if (liquid.current) host.dataset.on = "";
    return () => {
      liquid.current?.close();
      liquid.current = null;
    };
  }, []);
  useEffect(() => liquid.current?.fill(fill), [fill]);
  useImperativeHandle(ref, () => ({
    touch: (across) => liquid.current?.touch(across),
    touchAt: (x, y) => liquid.current?.touchAt(x, y),
    stir: () => liquid.current?.stir(),
  }));

  return (
    <div className={cn("liquid", className)} data-tour={tour}>
      <div className="liquid-room" aria-hidden="true" style={{ inset: -ROOM }}>
        <canvas ref={canvas} />
      </div>
      {children}
    </div>
  );
}
