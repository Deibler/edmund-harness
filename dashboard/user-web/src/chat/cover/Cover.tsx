import { Button } from "@/components/ui/button";
import { useState } from "react";
import { setCovered } from "../state/cover";

const KEY = "notes";
const kept = () => {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
};

/** A plain page for notes. It works as one: what is typed here stays in this browser. */
export function Cover() {
  const [text, setText] = useState(kept);
  const write = (next: string) => {
    setText(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Private browsing: it lasts while the page is open.
    }
  };
  return (
    <main className="fixed inset-0 z-50 flex flex-col bg-card">
      <header className="flex h-(--bar-height) shrink-0 items-center justify-between border-b px-4 sm:px-6">
        <h1 className="font-sans text-[0.9375rem] font-medium">Notes</h1>
        <Button variant="ghost" size="lg" onClick={() => setCovered(false)}>
          Back
        </Button>
      </header>
      <textarea
        aria-label="Notes"
        placeholder="Start typing"
        value={text}
        onChange={(e) => write(e.target.value)}
        className="mx-auto w-full max-w-(--reading-width) flex-1 resize-none bg-transparent px-4 py-8 leading-relaxed outline-none placeholder:text-muted-foreground sm:px-6"
      />
    </main>
  );
}
