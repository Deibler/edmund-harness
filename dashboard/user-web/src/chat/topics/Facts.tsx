import type { Topic } from "@api/chat/types";

/** The few things they would look up. */
export function Facts({ topic: { facts } }: { topic: Topic }) {
  if (facts.length === 0) return null;
  return (
    <dl className="facts tnum">
      {facts.map((f) => (
        <div key={f.label}>
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}
