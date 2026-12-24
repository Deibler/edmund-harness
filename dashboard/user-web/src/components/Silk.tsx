import { setPace } from "@/lib/gl/motion";
import { type Silk as Handle, startSilk } from "@/lib/gl/silk";
import { useEffect, useRef } from "react";

/**
 * A background that fills its parent. Its colours are the theme's `--silk-*`.
 * It is calm behind whatever is marked `data-words`, and moves while `moving`.
 */
export function Silk({ moving = true }: { moving?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const silk = useRef<Handle>(null);
  useEffect(() => {
    if (!canvas.current) return;
    silk.current = startSilk(canvas.current);
    if (silk.current) canvas.current.dataset.on = "";
    return () => {
      silk.current?.close();
      silk.current = null;
    };
  }, []);
  useEffect(() => {
    setPace(moving);
    silk.current?.liven(moving);
  }, [moving]);
  return (
    <div className="silk" aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}
