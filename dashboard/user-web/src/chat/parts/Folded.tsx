import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

/** The first lines of something long. The rest opens where it stands. */
export function Folded({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const look = () => setLong(el.scrollHeight > el.clientHeight + 4);
    look();
    const watch = new ResizeObserver(look);
    watch.observe(el);
    return () => watch.disconnect();
  }, [open]);
  return (
    <>
      <div ref={box} className="folded" data-cut={(long && !open) || undefined} data-open={open}>
        {children}
      </div>
      {long ? (
        <button
          type="button"
          className="folded-more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </>
  );
}
