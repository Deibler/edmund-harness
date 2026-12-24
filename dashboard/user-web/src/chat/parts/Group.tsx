import type { ReactNode } from "react";

/** Rows of one kind under a plain heading. Nothing at all when there are none. */
export function Group<T>({
  title,
  items,
  children,
}: { title: string; items: T[]; children: (item: T) => ReactNode }) {
  if (items.length === 0) return null;
  return (
    <section className="pb-7">
      <h2 className="group-title">{title}</h2>
      <div className="line-card">{items.map(children)}</div>
    </section>
  );
}
