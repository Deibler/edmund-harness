import type { JobPage } from "@api/chat/types";
import { MessageFiles } from "../files/MessageFiles";
import { Report } from "../tasks/AgentThread";

/** What came of a job, or how far it got. */
export function Result({ job }: { job: JobPage }) {
  const { results, helpers, summary, status, full } = job;
  const [last] = results;
  const missing = helpers.filter((h) => h.state === "failed");
  const files = results.flatMap((r) => r.files);
  const unchecked = results.map((r) => r.unchecked).filter(Boolean);
  return (
    <div className="job-result">
      {summary ? <p className="standing">{summary}</p> : null}
      {status === "done" && !full && !summary ? (
        <p className="standing">Edmund told you what came of it in your conversation.</p>
      ) : null}
      {missing.map((h) => (
        <p key={h.id}>
          {h.name} did not finish{h.why ? `: ${h.why}` : "."}
        </p>
      ))}
      {last ? <Report text={last.text} /> : null}
      {files.length > 0 ? (
        <div className="pt-4">
          <MessageFiles files={files} />
        </div>
      ) : null}
      {unchecked.map((u) => (
        <p key={u} className="unchecked">
          Not checked: {u}
        </p>
      ))}
    </div>
  );
}
