import { type Token, type Tokens, lexer } from "marked";

/**
 * Markdown read into its parts, and what a link in it may be.
 *
 * The text can be anybody's: a page Edmund read, a file somebody sent. Quotes
 * inside quotes a thousand deep ran the browser out of room and took the whole
 * page with them, and twice the spaces in a row take the reader four times as
 * long: half a second for 64,000 (2026-12-23).
 */

/** Deeper than anybody writes. Past it, text is shown as it was typed. */
const DEEPEST = 40;
/** That many quotes or lists begun in one line: the reader is kept from the rest of them. */
const DEEP_LINE = new RegExp(
  `^((?:[ \\t]*(?:>|[-*+](?=[ \\t])|\\d{1,9}[.)](?=[ \\t]))){${DEEPEST}})[ \\t]*`,
  "gm",
);
const LONG_GAP = /[ \t]{400,}/g;

export function readMarkdown(text: string): Token[] {
  const typed = (raw: string): Token => ({ type: "text", raw, text: raw });
  /** Puts what is too deep back as it was typed, in place. */
  const cut = (tokens: Token[], left: number): Token[] => {
    for (const [i, token] of tokens.entries()) {
      const inside = partsOf(token);
      if (inside.length > 0 && left === 0) tokens[i] = typed(token.raw);
      else for (const part of inside) cut(part, left - 1);
    }
    return tokens;
  };
  try {
    const bounded = text.replace(LONG_GAP, " ").replace(DEEP_LINE, "$1 \\");
    return cut(lexer(bounded, { gfm: true, breaks: true }), DEEPEST);
  } catch {
    // So deep that the reader itself gave up.
    return [typed(text)];
  }
}

function partsOf(token: Token): Token[][] {
  const {
    tokens,
    items = [],
    header = [],
    rows = [],
  } = token as Partial<Tokens.List> & Partial<Tokens.Table> & { tokens?: Token[] };
  const cells = [header, ...rows].flat();
  return [tokens, ...[...items, ...cells].map((part) => part.tokens)].filter(
    (t) => t !== undefined,
  );
}

/** Where a link may go: the web, mail or a phone. A text it starts is not written for them. */
export function linkTo(href: string): string | null {
  if (/^sms:/i.test(href)) return href.replace(/[?&;].*$/s, "");
  return /^(https?:|mailto:|tel:)/i.test(href) ? href : null;
}

/** The site a link goes to, when its own words are the address of another. */
export function hostBehind(words: string, href: string): string | null {
  const real = siteOf(href);
  if (!real || !/^https?:/i.test(href)) return null;
  // `https://bank.example@evil.example` goes to the second.
  if (new URL(href).username) return real;
  const plain = words.replace(/[*_`~\p{Cf}]/gu, "").trim();
  const said = /^((https?:\/\/|www\.)\S+|([\p{L}\p{N}-]+\.)+\p{L}{2,}([/?#:]\S*)?)$/iu.exec(
    plain,
  )?.[1];
  if (!said) return null;
  const claimed = siteOf(/^https?:/i.test(said) ? said : `https://${said}`);
  return claimed === real || (claimed && real.endsWith(`.${claimed}`)) ? null : real;
}

function siteOf(address: string): string | null {
  try {
    return new URL(address).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}
