import { Markdown } from "@/components/Markdown";
import { Empty, PageTitle } from "@/components/PageTitle";
import type { PortalPageData } from "@/types";

export function Memory({ data }: { data: PortalPageData }) {
  return (
    <div>
      <PageTitle
        title="Memory"
        lede="Edmund keeps a private notes file about each person he talks to. Preferences, context, things you told him to remember. This is yours, in full. It is read-only here: to change or forget something, tell him in Messages, or erase it under Privacy."
      />
      {data.personBody ? (
        <article className="rounded-xl bg-card px-5 py-6 ring-1 ring-foreground/10 sm:px-7 sm:py-8">
          <Markdown text={data.personBody.slice(0, 40_000)} className="memo" />
        </article>
      ) : (
        <Empty>No notes yet. He builds this up as you talk.</Empty>
      )}
    </div>
  );
}
