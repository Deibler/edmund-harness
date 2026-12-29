import { copyText } from "@/lib/copy";
import { hostBehind, linkTo, readMarkdown } from "@/lib/markdown";
import { cn } from "@/lib/utils";
import type { Token, Tokens } from "marked";
import { type ReactNode, memo, useMemo } from "react";
import { CopyButton } from "./CopyButton";
import { DataTable } from "./DataTable";
import { DraftBlock } from "./DraftBlock";

/**
 * Markdown as React elements, never as an HTML string: whatever a reply or a
 * file holds, it can only ever become the elements listed here. Raw HTML is
 * shown as the text it is, and a link goes nowhere but the web, mail or phone.
 *
 * Each block is drawn on its own and kept, so while a reply is being written
 * only its last block is drawn again.
 */
export const Markdown = memo(function Markdown({
  text,
  className,
}: { text: string; className?: string }) {
  const blocks = useMemo(() => readMarkdown(text), [text]);
  return (
    <div className={cn("prose-text", className)}>
      {blocks.map((block, i) => (
        <Block key={`${i}-${block.type}`} raw={block.raw} token={block} />
      ))}
    </div>
  );
});

const Block = memo(
  function Block({ token }: { raw: string; token: Token }) {
    return <>{blockOf(token)}</>;
  },
  (a, b) => a.raw === b.raw,
);

function blockOf(token: Token): ReactNode {
  switch (token.type) {
    case "heading": {
      // The page has its own title, so the largest heading in a text is a second level.
      const Tag = `h${Math.min((token as Tokens.Heading).depth + 1, 5)}` as "h2";
      return <Tag>{inline(token.tokens)}</Tag>;
    }
    case "paragraph":
      return <p>{inline(token.tokens)}</p>;
    case "text":
      return token.tokens ? inline(token.tokens) : token.text;
    case "code":
      // Words for somewhere else, as the website's note asks for them (src/webchat/note.ts).
      if ((token as Tokens.Code).lang === "email")
        return <DraftBlock text={token.text as string} />;
      return <CodeBlock text={token.text as string} lang={(token as Tokens.Code).lang} />;
    case "blockquote":
      return <blockquote>{(token.tokens ?? []).map(keyed)}</blockquote>;
    case "list":
      return <List token={token as Tokens.List} />;
    case "table":
      return <Table token={token as Tokens.Table} />;
    case "hr":
      return <hr />;
    case "space":
    case "def":
      return null;
    default:
      return token.raw;
  }
}

const keyed = (token: Token, i: number) => <Block key={i} raw={token.raw} token={token} />;

function List({ token }: { token: Tokens.List }) {
  const items = token.items.map((item, i) => (
    // A list only ever grows at its end.
    // biome-ignore lint/suspicious/noArrayIndexKey: see above
    <li key={i} className={item.task ? "list-none" : undefined}>
      {item.task ? <input type="checkbox" checked={item.checked} readOnly tabIndex={-1} /> : null}
      {item.tokens.filter((t) => t.type !== "checkbox").map(keyed)}
    </li>
  ));
  return token.ordered ? <ol start={Number(token.start) || 1}>{items}</ol> : <ul>{items}</ul>;
}

function Table({ token }: { token: Tokens.Table }) {
  const cells = (row: Tokens.TableCell[], Tag: "th" | "td") =>
    row.map((cell, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: columns do not move
      <Tag key={i} style={{ textAlign: cell.align ?? undefined }}>
        {inline(cell.tokens)}
      </Tag>
    ));
  // Named for what its columns are about, so the file can be found again.
  const name = token.header
    .map((h) => h.text)
    .filter(Boolean)
    .slice(0, 3)
    .join(", ");
  return (
    <DataTable name={name.replace(/[^\p{L}\p{N} ,.$%-]/gu, "").slice(0, 60) || "Table"}>
      <thead>
        <tr>{cells(token.header, "th")}</tr>
      </thead>
      <tbody>
        {token.rows.map((row, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows do not move
          <tr key={i}>{cells(row, "td")}</tr>
        ))}
      </tbody>
    </DataTable>
  );
}

function inline(tokens: Token[] | undefined): ReactNode {
  return tokens?.map((t, i) => <Inline key={`${i}-${t.type}`} token={t} />);
}

function Inline({ token: t }: { token: Token }): ReactNode {
  switch (t.type) {
    case "strong":
      return <strong>{inline(t.tokens)}</strong>;
    case "em":
      return <em>{inline(t.tokens)}</em>;
    case "del":
      return <del>{inline(t.tokens)}</del>;
    case "codespan":
      return <code>{t.text}</code>;
    case "br":
      return <br />;
    case "link":
    case "image": {
      const href = linkTo(t.href);
      if (!href) return t.text;
      const host = hostBehind(t.text, href);
      return (
        <>
          <WebLink href={href}>{t.type === "link" ? inline(t.tokens) : t.text || href}</WebLink>
          {host ? <span className="link-host"> ({host})</span> : null}
        </>
      );
    }
    case "text":
      return t.tokens ? inline(t.tokens) : t.text;
    case "escape":
      return t.text;
    default:
      return t.raw;
  }
}

export function WebLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function CodeBlock({ text, lang }: { text: string; lang?: string }) {
  return (
    <figure className="code-block">
      <figcaption>
        <span>{lang || "text"}</span>
        <CopyButton copy={() => copyText(text)} label="Copy code" />
      </figcaption>
      <pre>
        <code>{text}</code>
      </pre>
    </figure>
  );
}
