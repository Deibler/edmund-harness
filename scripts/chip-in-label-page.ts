/** The page `chip-in-tune.ts label` serves. Message text only ever goes in
 *  through textContent: it is other people's words. */
export function labelPage(name: string, sitting: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Should ${name} jump in?</title>
<style>
:root{--bg:#f6f3ec;--ink:#1d1b18;--soft:#6d675d;--line:#d9d2c4;--card:#fffdf8;--them:#ebe6da;--him:#2f5d50;--him-ink:#fff;--focus:#b4562c}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--ink:#eee9df;--soft:#a39c8f;--line:#37342e;--card:#201e1b;--them:#302d28;--him:#3f7a69;--him-ink:#fff;--focus:#e08a5c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 -apple-system,system-ui,sans-serif;height:100dvh;display:flex;justify-content:center}
main{width:100%;max-width:620px;height:100%;padding:20px 20px 12px;display:flex;flex-direction:column;gap:8px}
#ask{flex:1;min-height:0}#ask>div{height:100%;grid-template-rows:auto auto auto minmax(0,1fr) auto auto auto auto}
h1{font-size:21px;margin:0;text-wrap:balance}
.top{display:flex;justify-content:space-between;gap:12px;color:var(--soft);font-size:14px;font-variant-numeric:tabular-nums}
.bar{height:3px;background:var(--line)}.bar i{display:block;height:100%;background:var(--him);width:0}
#thread{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:3px;overflow-y:auto}
#thread>:first-child{margin-top:auto}.gap{align-self:center;color:var(--soft);font-size:12px;margin:12px 0 4px}
.who{font-size:12px;color:var(--soft);margin:8px 0 1px 12px}
.b{max-width:82%;width:fit-content;padding:7px 12px;border-radius:16px;background:var(--them);overflow-wrap:anywhere;white-space:pre-wrap}
.me{align-self:flex-end;background:var(--him);color:var(--him-ink)}.who.me{background:none;color:var(--soft);margin:8px 12px 1px 0;padding:0}
.last{outline:2px solid var(--focus);outline-offset:2px}
.slot{align-self:flex-end;margin-top:10px;border:2px dashed var(--him);background:none;color:var(--soft)}
.row{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
button{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:13px 8px;cursor:pointer}
button:hover{border-color:var(--ink)}button:focus-visible,input:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.hint{margin:0;font-size:13px;color:var(--soft)}button{vertical-align:top}button b{display:block}button span{font-size:13px;color:var(--soft)}
button[aria-pressed=true]{border-color:var(--him);box-shadow:inset 0 0 0 1px var(--him)}
input{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:11px 12px;width:100%}
label{font-size:14px;color:var(--soft);display:grid;gap:6px}
.foot{display:flex;justify-content:space-between;gap:12px}.foot button{border:0;background:none;padding:8px 0;color:var(--soft);text-decoration:underline;text-underline-offset:3px}
#error{color:var(--focus);min-height:1.4em;font-size:14px}[hidden]{display:none!important}
</style></head><body><main>
<section id="ask">
<div style="display:grid;gap:14px">
<div class="top"><span id="where"></span><span id="count"></span></div><div class="bar"><i id="fill"></i></div>
<h1>Nobody has said his name. Should ${name} jump in right here?</h1>
<div id="thread"></div>
<div class="row">
<button data-l="yes"><b>Yes</b><span>I'd be glad he said something, if the line is decent</span></button>
<button data-l="either"><b>Either way</b><span>Wouldn't mind, wouldn't miss it</span></button>
<button data-l="no"><b>Stay out</b><span>Even a good line would feel off here</span></button></div>
<p class="hint">Judge the moment, not the line he might come up with. Keys: 1, 2, 3.</p>
<label>What would you want him to say? Optional, press / to type
<input id="line" maxlength="300" autocomplete="off"></label>
<div class="foot"><button id="back">Back (Z)</button><button id="stop">I'm finished</button></div>
</div></section>
<section id="end" hidden><div style="display:grid;gap:16px"><h1 id="endtitle"></h1><p id="endtext" style="margin:0"></p>
<div class="row" style="grid-template-columns:1fr 1fr"><button id="finish"><b>Finish</b></button><button id="more"><b>Keep going</b></button></div></div></section>
<div id="error" role="status"></div>
</main><script>
const $=id=>document.getElementById(id);let M=[],L={},i=0,goal=${sitting},busy=false;
const labelled=()=>M.filter(m=>L[m.row]).length;
function el(c,t){const e=document.createElement("div");e.className=c;e.textContent=t;return e}
function show(){
  const over=i>=Math.min(goal,M.length);$("ask").hidden=over;$("end").hidden=!over;
  if(over){const left=M.length-i;$("endtitle").textContent=labelled()+" labelled. That is enough to tune on.";
    $("endtext").textContent=left>0?"There are "+left+" more if you want to sharpen it.":"That was all of them.";$("more").hidden=left<=0;$("finish").focus();return}
  const m=M[i];$("where").textContent=m.chat+", "+m.when;$("count").textContent=(i+1)+" of "+Math.min(goal,M.length);
  $("fill").style.width=100*i/Math.min(goal,M.length)+"%";const t=$("thread");t.replaceChildren();let prev=null;
  m.lines.forEach((l,k)=>{if(l.gapMinutes>=20){prev=null;const h=l.gapMinutes/60;t.append(el("gap",h<1?Math.round(l.gapMinutes)+" minutes later":h<36?Math.round(h)+(Math.round(h)===1?" hour later":" hours later"):Math.round(h/24)+" days later"))}
    if(l.from!==prev)t.append(el("who"+(l.me?" me b":""),l.from));prev=l.from;
    t.append(el("b"+(l.me?" me":"")+(k===m.lines.length-1?" last":""),l.text))});
  t.append(el("b slot","${name}?"));
  const was=L[m.row];$("line").value=was&&was.line||"";document.querySelectorAll("[data-l]").forEach(b=>b.setAttribute("aria-pressed",String(!!was&&was.label===b.dataset.l)));
  document.activeElement&&document.activeElement.blur();t.scrollTop=t.scrollHeight}
async function post(p,b){const r=await fetch(p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b||{})});if(!r.ok)throw new Error("HTTP "+r.status)}
async function pick(label){if(busy||$("ask").hidden)return;busy=true;const m=M[i],line=$("line").value;
  try{await post("/label",{row:m.row,label,line});L[m.row]={label,line};i++;$("error").textContent="";show()}
  catch(e){$("error").textContent="That one was not saved. Is the script still running? ("+e.message+")"}busy=false}
const back=()=>{if(i>0){i--;show()}};
async function finish(){try{await post("/done")}catch(e){}$("ask").hidden=true;$("end").hidden=false;$("endtitle").textContent="Saved. You can close this tab.";$("endtext").textContent=labelled()+" labels are in.";$("finish").parentElement.hidden=true}
document.querySelectorAll("[data-l]").forEach(b=>b.onclick=()=>pick(b.dataset.l));
$("back").onclick=back;$("stop").onclick=()=>{goal=i;show()};$("finish").onclick=finish;$("more").onclick=()=>{goal=M.length;show()};
addEventListener("keydown",e=>{if(e.metaKey||e.ctrlKey||e.altKey)return;if(e.target===$("line")){if(e.key==="Escape"||e.key==="Enter")$("line").blur();return}
  const l={1:"yes",2:"either",3:"no"}[e.key];if(l){e.preventDefault();pick(l)}else if(e.key==="z"||e.key==="Z")back();else if(e.key==="/"){e.preventDefault();$("line").focus()}});
fetch("/moments").then(r=>r.json()).then(d=>{M=d.moments;L=d.labels;i=M.findIndex(m=>!L[m.row]);if(i<0)i=M.length;if(i>=goal)goal=M.length;show()}).catch(e=>{$("error").textContent="Could not load the moments: "+e.message});
</script></body></html>`;
}

/** The page `chip-in-tune.ts choose` serves: lines he wrote, and no response. */
export function choosePage(name: string): string {
  const base = labelPage(name, 0);
  const style = base.slice(base.indexOf("<style>"), base.indexOf("</style>"));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>What should ${name} send?</title>
${style}
#ask{display:flex;flex-direction:column;gap:12px}#thread{flex:1;min-height:150px}#ask>div.top,#ask>div.bar,#ask>div.foot{height:auto;grid-template-rows:none}
#ask>#thread{height:auto}#options{height:auto!important;display:grid;gap:8px;grid-template-rows:none!important}
#options button{text-align:left;padding:10px 14px;display:flex;gap:12px;align-items:baseline}#options button b{color:var(--soft);font-weight:400;font-size:13px;min-width:1ch}
#options button span{font-size:16px;color:var(--ink);overflow-wrap:anywhere}#options .none{border-style:dashed}
@media (min-width:760px){main{max-width:860px}#options{grid-template-columns:1fr 1fr}#options .none{grid-column:1/-1}}
</style></head><body><main>
<section id="ask">
<div class="top"><span id="where"></span><span id="count"></span></div><div class="bar"><i id="fill"></i></div>
<h1>What should ${name} send here?</h1>
<div id="thread"></div>
<div id="options"></div>
<label>Or write a better one, press / to type and Enter to save
<input id="line" maxlength="300" autocomplete="off"></label>
<div class="foot"><button id="back">Back (Z)</button><button id="stop">I'm finished</button></div>
</section>
<section id="end" hidden><div style="display:grid;gap:16px"><h1 id="endtitle"></h1><button id="finish"><b>Finish</b></button></div></section>
<div id="error" role="status"></div>
</main><script>
const $=id=>document.getElementById(id);let M=[],C={},i=0,busy=false;
function el(c,t){const e=document.createElement("div");e.className=c;e.textContent=t;return e}
function option(key,text,on,cls,send){const b=document.createElement("button"),k=document.createElement("b"),s=document.createElement("span");k.textContent=key;s.textContent=text;b.append(k,s);b.className=cls;b.setAttribute("aria-pressed",String(on));b.onclick=send;return b}
function show(){
  const over=i>=M.length;$("ask").hidden=over;$("end").hidden=!over;
  if(over){$("endtitle").textContent=Object.keys(C).length+" answered.";$("finish").focus();return}
  const m=M[i],was=C[m.row];$("where").textContent=m.chat+", "+m.when;$("count").textContent=(i+1)+" of "+M.length;$("fill").style.width=100*i/M.length+"%";
  const t=$("thread");t.replaceChildren();let prev=null;
  m.lines.forEach((l,k)=>{if(l.gapMinutes>=20){prev=null;const h=l.gapMinutes/60;t.append(el("gap",h<1?Math.round(l.gapMinutes)+" minutes later":h<36?Math.round(h)+(Math.round(h)===1?" hour later":" hours later"):Math.round(h/24)+" days later"))}
    if(l.from!==prev)t.append(el("who"+(l.me?" me b":""),l.from));prev=l.from;t.append(el("b"+(l.me?" me":"")+(k===m.lines.length-1?" last":""),l.text))});
  $("options").replaceChildren(...m.options.map((o,k)=>option(String(k+1),o,!!was&&was.line===o,"",()=>pick(o))),option("0","No response",!!was&&was.line===null&&!was.own,"none",()=>pick(null)));
  $("line").value=was&&was.own||"";document.activeElement&&document.activeElement.blur();t.scrollTop=t.scrollHeight}
async function post(p,b){const r=await fetch(p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b||{})});if(!r.ok)throw new Error("HTTP "+r.status)}
async function pick(line,own){if(busy||$("ask").hidden)return;busy=true;const m=M[i];
  try{await post("/label",{row:m.row,line,own});C[m.row]={line,own};i++;$("error").textContent="";show()}
  catch(e){$("error").textContent="That one was not saved. Is the script still running? ("+e.message+")"}busy=false}
const back=()=>{if(i>0){i--;show()}};
$("back").onclick=back;$("stop").onclick=()=>{i=M.length;show()};
$("finish").onclick=async()=>{try{await post("/done")}catch(e){}$("endtitle").textContent="Saved. You can close this tab.";$("finish").hidden=true};
addEventListener("keydown",e=>{if(e.metaKey||e.ctrlKey||e.altKey)return;if(e.target===$("line")){if(e.key==="Escape")$("line").blur();if(e.key==="Enter"&&$("line").value.trim())pick(null,$("line").value.trim());return}
  const m=M[i];if(!m)return;if(e.key==="0"){e.preventDefault();pick(null)}else if(m.options[Number(e.key)-1]){e.preventDefault();pick(m.options[Number(e.key)-1])}else if(e.key==="z"||e.key==="Z")back();else if(e.key==="/"){e.preventDefault();$("line").focus()}});
fetch("/moments").then(r=>r.json()).then(d=>{M=d.moments;C=d.choices;i=M.findIndex(m=>!C[m.row]);if(i<0)i=M.length;show()}).catch(e=>{$("error").textContent="Could not load the moments: "+e.message});
</script></body></html>`;
}
