import type { ToolContext } from "../../src/mcp/context.ts";
import type { ToolDef } from "../../src/mcp/tools/types.ts";
import { mirrorConfig } from "./config.ts";
import { UpdateInput, toContentInput } from "./src/content-input.ts";
import { contentTools } from "./tools/content.ts";
import { displayTools } from "./tools/display.ts";
import { mirrorKit } from "./tools/kit.ts";
import { lookTools } from "./tools/look.ts";
import { refreshTools } from "./tools/refresh.ts";
import { stateTools } from "./tools/state.ts";

// Scripts in the sandboxes import these from here (tests/sandbox-api.test.ts).
export { UpdateInput, toContentInput };

export function mirrorTools(ctx: ToolContext): ToolDef[] {
  if (!mirrorConfig(ctx.config).enabled) return [];
  const kit = mirrorKit(ctx);
  return [
    ...contentTools(kit),
    ...lookTools(kit),
    ...displayTools(kit),
    ...stateTools(kit),
    ...refreshTools(kit),
  ];
}
