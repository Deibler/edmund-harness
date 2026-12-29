import { Markdown } from "@/components/Markdown";
import { withoutEmptyBullet } from "@/lib/writing";
import { Caught } from "../Caught";
import { PlainText } from "./PlainText";

/** What he or an agent wrote, set out. What cannot be set out is shown as it was sent. */
export const Written = ({ text, className }: { text: string; className?: string }) => (
  <Caught instead={<PlainText text={text} />}>
    <Markdown text={withoutEmptyBullet(text)} className={className} />
  </Caught>
);
