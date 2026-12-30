/**
 * The website's side of its line to the server, run outside a browser: prints
 * how often a list was read after each thing that came down the line. It runs
 * in a process of its own, because the page's modules read the browser's
 * globals as they load and keep what they read.
 */
type Line = { onopen: () => void; onmessage: (e: { data: string }) => void };

const asked: string[] = [];
let line: Line;
const nothing = { addEventListener() {}, removeEventListener() {} };
Object.assign(globalThis, nothing, {
  document: { ...nothing, hidden: false, documentElement: { dataset: {} } },
  location: { hash: "" },
  history: { state: null, replaceState() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  EventSource: class {
    constructor() {
      line = this as unknown as Line;
    }
    close() {}
  },
  fetch: async (path: string) => {
    asked.push(path);
    return Response.json({ items: [] });
  },
});
const { connect } = await import("../../dashboard/user-web/src/chat/state/connection.ts");
const { refresh } = await import("../../dashboard/user-web/src/chat/state/resource.ts");

const running = {
  id: "t1",
  startedMs: 1,
  replyTo: "website",
  phase: "working",
  steps: [],
  text: "",
};
const hear = (turn: typeof running | null) =>
  line.onmessage({ data: JSON.stringify({ type: "turn", turn }) });
const read: Record<string, number> = {};
const after = async (what: string, act: () => void) => {
  act();
  await Bun.sleep(1);
  read[what] = asked.splice(0).filter((path) => path.endsWith("/library")).length;
};

const disconnect = connect();
await after("the page opened", () => {
  refresh("/library");
  line.onopen();
});
// Every line begins by saying whether a turn is running.
await after("the line said nothing is running", () => hear(null));
await after("a turn began", () => hear(running));
await after("the turn ended", () => hear(null));
await after("the line came back", () => line.onopen());
disconnect();
console.log(JSON.stringify(read));
