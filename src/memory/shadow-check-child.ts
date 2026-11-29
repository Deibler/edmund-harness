/**
 * The check of the recall index's FTS shadow, as the process the daemon
 * starts for it once at boot (VectorStore.repairShadowOffThread). The index's
 * path is the argument and the result leaves on stdout as JSON; nothing else
 * is printed there. It opens the store as every reader does and repairs
 * nothing: a rebuild is the daemon's, on the daemon's own connection.
 */
import { VectorStore } from "./vector-store.ts";

const path = process.argv[2];
if (!path) {
  console.error("usage: shadow-check-child <index path>");
  process.exit(2);
}
const store = new VectorStore(path);
try {
  process.stdout.write(JSON.stringify({ drift: store.checkShadow() }));
} finally {
  store.close();
}
