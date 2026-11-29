/**
 * The sandbox walk, as the process the daemon starts for it each tick
 * (artifact-walk.ts). The request arrives on stdin and the result leaves on
 * stdout, both as JSON; nothing else is printed there.
 */
import { type ArtifactWalkRequest, walkSandboxes } from "./artifact-walk.ts";

const request = JSON.parse(await Bun.stdin.text()) as ArtifactWalkRequest;
process.stdout.write(JSON.stringify(walkSandboxes(request)));
