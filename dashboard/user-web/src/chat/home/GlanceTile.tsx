import { cn } from "@/lib/utils";
import {
  BellIcon,
  CheckIcon,
  CornerDownRightIcon,
  type LucideIcon,
  MessageCircleIcon,
  SquarePenIcon,
} from "lucide-react";
import type { PointerEvent, ReactNode } from "react";
import { DownloadButton } from "../files/DownloadButton";
import { FileFace } from "../files/FileTile";
import { asFile, view } from "../files/file";
import { CloseMark } from "../parts/Close";
import { show } from "../state/ui";
import { AreaIcon } from "../topics/AreaIcon";
import type { Glance } from "./glances";

const ICONS: Partial<Record<Glance["opens"]["page"], LucideIcon>> = {
  reminders: BellIcon,
  conversation: MessageCircleIcon,
  task: SquarePenIcon,
  agent: CheckIcon,
  tasks: CheckIcon,
};

function Mark({ of: { topic, file, opens } }: { of: Glance }): ReactNode {
  if (topic) return <AreaIcon area={topic.area} />;
  if (file) return <FileFace item={file} />;
  const Icon = ICONS[opens.page] ?? CornerDownRightIcon;
  return <Icon aria-hidden="true" />;
}

/** One thing that matters now, in a drop of the glass. All of it opens what it is about. */
export function GlanceTile({
  glance: g,
  onTouch,
}: { glance: Glance; onTouch: (e: PointerEvent) => void }) {
  const { file } = g;
  const open = () => {
    if (file?.kind === "page") window.open(file.url, "_blank", "noopener");
    else if (file) view(asFile(file));
    else show(g.opens.page, g.opens.id);
  };
  return (
    <article
      data-drop={g.lead ? "metal" : ""}
      className="glance"
      onPointerEnter={onTouch}
      onPointerDown={onTouch}
    >
      <p className="glance-label">
        <span className="glance-mark">
          <Mark of={g} />
        </span>
        <span className="truncate">{g.label}</span>
      </p>
      <button type="button" onClick={open} className={cn("glance-value", g.unit && "tnum")}>
        <span className="glance-words">
          <span data-number={g.unit ? "" : undefined}>{g.value}</span>
          {g.unit ? <small>{g.unit}</small> : null}
        </span>
      </button>
      <p className="glance-line">{g.line}</p>
      <div className="glance-corner">
        {file && file.kind !== "page" ? (
          <DownloadButton file={file} className="max-md:hidden" />
        ) : null}
        <CloseMark title={g.unit ? g.line : g.value} what={g.closes} />
      </div>
    </article>
  );
}
