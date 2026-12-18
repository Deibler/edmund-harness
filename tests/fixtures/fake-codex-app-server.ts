// A stand-in for `codex app-server`: answers the handshake and the meter
// read the way CLI 0.179 does, in JSON lines. Its argument picks the answer.
const mode = process.argv[2] ?? "ok";
const say = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
let initialized = false;
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
    const message = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    if (message.method === "initialize") {
      if (mode === "silent") continue;
      say({ id: message.id, result: { userAgent: "fake", codexHome: "/nowhere" } });
    } else if (message.method === "initialized") {
      initialized = true;
    } else if (message.method === "account/rateLimits/read") {
      if (!initialized) {
        say({ id: message.id, error: { code: -32600, message: "Not initialized" } });
      } else if (mode === "signed-out") {
        say({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null } } });
      } else {
        say({
          id: message.id,
          result: {
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: 1798126839 },
              secondary: null,
              planType: "plus",
            },
          },
        });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
