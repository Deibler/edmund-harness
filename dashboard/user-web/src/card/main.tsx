import { Liquid } from "@/components/Liquid";
import { Silk } from "@/components/Silk";
import { Wordmark } from "@/components/Wordmark";
import { ArrowRightIcon, ArrowUpIcon } from "lucide-react";
import { createRoot } from "react-dom/client";
import "../index.css";
import "./card.css";

/**
 * The picture a link to the site is shown with, drawn with the site's own
 * cloth, glass and letters in a window of 640 by 336 (brand.md says how). `card.html` is the site itself,
 * `card.html?open` the link Edmund sends.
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

createRoot(document.getElementById("root") as HTMLElement).render(
  <>
    <Silk />
    <main className="card">{location.search === "?open" ? <Invitation /> : <Site />}</main>
  </>,
);
