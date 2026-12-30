import { useState } from "react";
import { Field } from "../composer/Field";
import { type ApiError, post } from "../state/api";
import { useKept } from "../state/kept";

/** To say something on a job. It is for Edmund, who passes on what the others need of it. */
export function JobField({ job, onSaid }: { job: string; onSaid: () => void }) {
  const [text, setText] = useKept(`job/${job}`, "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const ready = text.trim() !== "" && !busy;
  const send = async () => {
    setBusy(true);
    try {
      await post(`/jobs/${job}/posts`, { text: text.trim() });
      setText("");
      setNotice(null);
      onSaid();
    } catch (err) {
      setNotice((err as ApiError).message);
    }
    setBusy(false);
  };
  return (
    <div className="talk-field">
      <Field
        value={text}
        onChange={setText}
        onSend={() => {
          if (ready) void send();
          return ready;
        }}
        ready={ready}
        notice={notice}
        placeholder="Message Edmund"
      />
    </div>
  );
}
