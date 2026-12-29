import { Button } from "@/components/ui/button";
import { DownloadIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { downloadUrl } from "./file";

/** Saves a file. With `words` it says so; without, it is the arrow alone. */
export function DownloadButton({
  file,
  words,
  variant = "ghost",
  size,
  className,
}: {
  file: { name: string; url: string };
  words?: boolean;
} & Pick<ComponentProps<typeof Button>, "variant" | "size" | "className">) {
  return (
    <Button
      variant={variant}
      size={size ?? (words ? "sm" : "icon")}
      className={className}
      nativeButton={false}
      render={
        <a
          href={downloadUrl(file.url)}
          download={file.name}
          aria-label={words ? undefined : `Download ${file.name}`}
        >
          <DownloadIcon /> {words ? "Download" : null}
        </a>
      }
    />
  );
}
