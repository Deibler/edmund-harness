import type { ToolContext } from "../../src/mcp/context.ts";
import type { ToolDef } from "../../src/mcp/tools/types.ts";
import { printerConfig } from "./config.ts";
import { approvalTools } from "./tools/approval.ts";
import { approverTools } from "./tools/approvers.ts";
import { controlTools } from "./tools/control.ts";
import { jobTools } from "./tools/job.ts";
import { printerKit } from "./tools/kit.ts";
import { machineTools } from "./tools/machine.ts";
import { makerworldTools } from "./tools/makerworld.ts";
import { slicingTools } from "./tools/slicing.ts";
import { worklogTools } from "./tools/worklog.ts";

/**
 * The printer, as tools. Reading is open to every conversation: status,
 * camera, filament, errors, timelapses, slicing and previews. Moving the
 * printer is not: a print starts only through print_start, after the
 * approver's yes in chat.db, from the conversation that asked, with the
 * approved colors loaded and an empty plate; cancel and resume need their
 * own yes; pausing does not exist. The daemon re-checks all of it.
 */
export function printerTools(ctx: ToolContext): ToolDef[] {
  if (!printerConfig(ctx.config).enabled) return [];
  const kit = printerKit(ctx);
  return [
    ...machineTools(kit),
    ...slicingTools(kit),
    ...jobTools(kit),
    ...approvalTools(kit),
    ...controlTools(kit),
    ...worklogTools(kit),
    ...approverTools(kit),
    ...makerworldTools(kit),
  ];
}
