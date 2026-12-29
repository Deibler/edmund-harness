import { Liquid } from "@/components/Liquid";
import { Silk } from "@/components/Silk";
import { Wordmark } from "@/components/Wordmark";
import type { JobPicture } from "@api/chat/types";
import { ArrowRightIcon, ArrowUpIcon } from "lucide-react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { JobCard } from "./JobCard";
import "./card.css";

/**
 * The pictures links to the site are shown with, drawn with the site's own
 * cloth, glass and letters in a window of 640 by 336. `card.html` is the site
 * itself and `card.html?open` the link Edmund sends: both are drawn by hand
 * (brand.md says how). `card.html?job#<what is on it>` is a link to one job,
 * drawn by itself as the job starts (src/agents/job-card.ts).
 */

const Site = () => (
  <>
    <Wordmark size="lg" className="card-name" />
    <Liquid fill={1} className="composer">
      <div data-drop className="composer-field">
        Message Edmund
      </div>
      <span data-drop className="glass-button" data-ready="">
        <ArrowUpIcon />
      </span>
    </Liquid>
  </>
);

const Invitation = () => (
  <>
    <Wordmark size="lg" className="card-by" />
    <h1>Pick up where you left off</h1>
    <Liquid fill={1}>
      <span data-drop className="glass-button" data-ready="">
        Open my conversation <ArrowRightIcon />
      </span>
    </Liquid>
  </>
);

function Card() {
  switch (location.search) {
    case "?job":
      return (
        <JobCard {...(JSON.parse(decodeURIComponent(location.hash.slice(1))) as JobPicture)} />
      );
    case "?open":
      return <Invitation />;
    default:
      return <Site />;
  }
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <>
    <Silk />
    <main className="card">
      <Card />
    </main>
  </>,
);
