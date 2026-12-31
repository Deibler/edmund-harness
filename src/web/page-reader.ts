/** What a reader hands back: the page as HTML, as Markdown, or as the bytes of a PDF. */
export type ReadPage = {
  html?: string;
  markdown?: string;
  pdf?: Uint8Array;
  /**
   * With `html`, from a reader that rendered the page: the text a person
   * would see. Used when the HTML converts to much less than that, as it
   * does for a page built out of components the converter cannot see into.
   */
  text?: string;
  /** Set by a reader that serves a stored copy. */
  capturedAt?: string;
};

/**
 * A way to read a page other than asking the site plainly: the browser on
 * this Mac, or text somebody has stored. No reader solves a challenge or
 * hides what it is beyond a browser's own name: a site that refuses all of
 * them is reported as unreadable.
 *
 * There were two more until 2026-12-25. Cloudflare's renderer opened a page
 * about half the times it was asked (615 of 1,176); of 26 it had opened, the
 * site itself now gave 11 to an honest request and the browser 13 of the
 * rest. Headless Chrome had rescued one page in three weeks.
 */
export type PageReader = {
  /** Short name for the result and the log: "safari", "archive", "index". */
  name: string;
  /** How long this reader may take before the next one is tried. */
  timeoutMs: number;
  /** Opens the live page in a browser. A site known to need one is opened here first. */
  browser?: boolean;
  /** Asked after all the others, and not at all when one of them has an older copy to give. */
  lastResort?: boolean;
  /** The page, or null when this reader has nothing. May throw. */
  read(url: string): Promise<ReadPage | null>;
};
