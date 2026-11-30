/**
 * The pages a person sees while connecting a server of their own: the one the
 * link opens, and the one their sign-in returns to. Server-rendered and
 * self-contained, like the portal's fallback page: they are opened once, on a
 * phone, from a text message, and must not wait on a bundle.
 */

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STYLE = `<style>
:root{color-scheme:dark;--bg:#0b0d12;--panel:#141821;--line:#252b3a;--text:#e9ecf3;--dim:#9aa3b6;--accent:#5b8cff;--good:#34c759;--bad:#ff5b5b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:460px;margin:0 auto;padding:48px 20px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:24px}
.tag{display:inline-block;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);margin-bottom:10px}
.tag.good{color:var(--good)}.tag.bad{color:var(--bad)}
h1{font-size:22px;line-height:1.25;margin:0 0 12px}
p{margin:0 0 12px;color:var(--dim)}
p b{color:var(--text);font-weight:600}
a.button{display:block;margin-top:20px;padding:14px 16px;border-radius:10px;background:var(--accent);color:#fff;text-align:center;text-decoration:none;font-weight:600}
a.quiet{display:block;margin-top:14px;text-align:center;color:var(--dim);font-size:14px}
</style>`;

export type ConnectPage = {
  /** A short label above the heading, and whether it is good or bad news. */
  tag: string;
  tone?: "good" | "bad";
  title: string;
  /** Paragraphs. Text between ** and ** is shown strong; everything is escaped. */
  body: string[];
  action?: { label: string; href: string };
  quiet?: { label: string; href: string };
};

const strong = (escaped: string) => escaped.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");

export function renderConnectPage(page: ConnectPage): string {
  const paragraphs = page.body.map((p) => `<p>${strong(esc(p))}</p>`).join("");
  const action = page.action
    ? `<a class="button" href="${esc(page.action.href)}">${esc(page.action.label)}</a>`
    : "";
  const quiet = page.quiet
    ? `<a class="quiet" href="${esc(page.quiet.href)}">${esc(page.quiet.label)}</a>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(page.title)}</title>${STYLE}</head><body><main><div class="card"><span class="tag${page.tone ? ` ${page.tone}` : ""}">${esc(page.tag)}</span><h1>${esc(page.title)}</h1>${paragraphs}${action}${quiet}</div></main></body></html>`;
}
