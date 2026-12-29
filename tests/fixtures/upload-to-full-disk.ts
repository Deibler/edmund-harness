/** Receives a file in a process that cannot write one. Run by tests/webchat-site-files.test.ts. */
import { readdirSync } from "node:fs";
import { receiveUpload } from "../../dashboard/server/chat/uploads.ts";
import { folderName } from "../../src/webchat/files.ts";

const dataDir = process.argv[2]!;
const sessionKey = "imessage:dm:+15550100009";
let sent = 0;
const body = new ReadableStream<Uint8Array>({
  pull(out) {
    out.enqueue(new Uint8Array(256 * 1024));
    if (++sent === 16) out.close();
  },
});
const to = { dataDir, sessionKey, name: "a.bin", maxBytes: 8 * 1024 ** 2 };
const said = await receiveUpload(body, to).then(
  () => "taken",
  () => "refused",
);
// Long enough for a rejection nobody waited for to end the process.
await Bun.sleep(50);
const left = readdirSync(`${dataDir}/webchat/${folderName(sessionKey)}`).length;
console.log(`${said}, still here, ${left === 0 ? "nothing" : "something"} left behind`);
