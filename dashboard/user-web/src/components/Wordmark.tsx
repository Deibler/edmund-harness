import { cn } from "@/lib/utils";
import { LARGE, SMALL } from "./wordmark-cuts";

const SIZES = {
  md: { cut: SMALL, height: "h-[1.125rem]" },
  lg: { cut: LARGE, height: "h-7 sm:h-9" },
};

/** The name with its star. Drawn, not typeset, so it looks the same everywhere. */
export function Wordmark({
  className,
  size = "md",
  working,
}: {
  className?: string;
  size?: keyof typeof SIZES;
  /** The star breathes while Edmund is at work. */
  working?: boolean;
}) {
  const { cut, height } = SIZES[size];
  return (
    <svg
      viewBox={`0 0 ${cut.width} ${cut.height}`}
      role="img"
      aria-label="Edmund"
      data-working={working || undefined}
      className={cn("wordmark w-auto shrink-0 text-ink", height, className)}
    >
      <path d={cut.letters} fill="currentColor" />
      <path d={cut.star} className="star fill-amber" />
    </svg>
  );
}
