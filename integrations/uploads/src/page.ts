/**
 * The page behind a chat's upload link. Plain HTML and a little script: pick
 * files, and each one goes up in pieces, three at a time, with retries, while
 * the screen is kept awake so a phone does not sleep halfway through a clip.
 */
export function uploadPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Send files to Edmund</title><style>
:root{--bg:#faf8f4;--ink:#1d1b18;--muted:#6b665e;--line:#e4dfd6;--bar:#2f6f4f;--bad:#a33a2a}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--ink:#ece8e1;--muted:#9a948a;--line:#2c2a26;--bar:#5fb38a;--bad:#e0705f}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:28px 16px}
h1{font-size:22px;margin:0 0 4px}p{color:var(--muted);margin:0 0 20px}
label{display:block;text-align:center;padding:16px;border:1px solid var(--line);border-radius:10px;font-weight:600;cursor:pointer}
input{display:none}ul{list-style:none;padding:0;margin:20px 0 0}
li{padding:12px 0;border-top:1px solid var(--line)}.n{font-weight:600;word-break:break-word}
.s{color:var(--muted);font-size:14px}.bad{color:var(--bad)}
.track{height:6px;background:var(--line);border-radius:3px;margin-top:6px;overflow:hidden}
.fill{height:100%;width:0;background:var(--bar);transition:width .3s}
#note{margin-top:16px}
</style></head><body><main>
<h1>Send files to Edmund</h1>
<p>Photos and videos at full size, with no iMessage limit. Keep this page open until each one says sent.</p>
<label>Choose files<input id="pick" type="file" multiple></label>
<ul id="list"></ul><p id="note"></p>
</main><script>
const base = location.pathname.replace(/\\/?$/, "/");
const list = document.getElementById("list"), note = document.getElementById("note");
const todo = []; let busy = false, lock = null;
const size = (b) => b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB";
document.getElementById("pick").addEventListener("change", (e) => {
  for (const f of e.target.files) todo.push({ f, row: row(f) });
  e.target.value = ""; run();
});
function row(f) {
  const li = document.createElement("li");
  li.innerHTML = '<div class="n"></div><div class="s"></div><div class="track"><div class="fill"></div></div>';
  li.querySelector(".n").textContent = f.name;
  const s = li.querySelector(".s"), fill = li.querySelector(".fill");
  s.textContent = size(f.size) + " · waiting";
  list.append(li);
  return {
    progress: (x) => { fill.style.width = (x * 100).toFixed(1) + "%"; s.textContent = size(f.size) + " · " + Math.floor(x * 100) + "%"; },
    done: () => { fill.style.width = "100%"; s.textContent = size(f.size) + " · sent"; },
    fail: (m) => { s.textContent = m; s.className = "s bad"; },
  };
}
async function awake() {
  try { lock = await navigator.wakeLock?.request("screen"); } catch { lock = null; }
}
document.addEventListener("visibilitychange", () => { if (busy && document.visibilityState === "visible") awake(); });
addEventListener("beforeunload", (e) => { if (busy) e.preventDefault(); });
async function run() {
  if (busy) return;
  busy = true; note.textContent = ""; await awake();
  let failed = 0;
  while (todo.length) {
    const { f, row } = todo.shift();
    try { await send(f, row); } catch (e) { failed++; row.fail(e.message + " Pick it again to pick up where it stopped."); }
  }
  busy = false; lock?.release?.().catch(() => {});
  note.textContent = failed ? "" : "All sent. I'll text you once I've had a look.";
}
async function send(f, row) {
  const s = await retry(() => call("start", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: f.name, size: f.size, type: f.type, lastModified: f.lastModified }) }));
  const n = Math.ceil(f.size / s.chunkBytes), have = new Set(s.have);
  const left = [...Array(n).keys()].filter((i) => !have.has(i));
  let sent = f.size - left.reduce((t, i) => t + Math.min(s.chunkBytes, f.size - i * s.chunkBytes), 0), next = 0;
  row.progress(sent / f.size);
  const worker = async () => {
    while (next < left.length) {
      const i = left[next++];
      const piece = f.slice(i * s.chunkBytes, Math.min(f.size, (i + 1) * s.chunkBytes));
      await retry(() => call("chunk/" + s.id + "/" + i, { method: "PUT", body: piece }));
      sent += piece.size; row.progress(sent / f.size);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await retry(() => call("finish/" + s.id, { method: "POST" }));
  row.done();
}
async function call(path, opts) {
  const r = await fetch(base + path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.error || "The upload stopped (" + r.status + ").");
    e.final = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
    throw e;
  }
  return j;
}
async function retry(fn) {
  for (let a = 0; ; a++) {
    try { return await fn(); }
    catch (e) { if (e.final || a >= 6) throw e; await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** a))); }
  }
}
</script></body></html>`;
}
