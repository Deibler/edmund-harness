import { z } from "zod";
import type { ToolDef } from "../../../src/mcp/tools/types.ts";
import type { MirrorKit } from "./kit.ts";

const StateKeyInput = z.object({
  widget_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,79}$/),
  key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,79}$/),
});

/** What widgets remember, and what was done to them. */
export function stateTools(kit: MirrorKit): ToolDef[] {
  const { withStore } = kit;
  return [
    {
      name: "mirror_widget_state_get",
      description: "Read one structured state value for a persistent mirror tracker/widget.",
      inputSchema: StateKeyInput,
      handler: async ({ widget_id, key }) => {
        const value = withStore((store) => store.getWidgetState(widget_id, key));
        return {
          content: [
            {
              type: "text",
              text: value === undefined ? "not set" : JSON.stringify(value),
            },
          ],
        };
      },
    },
    {
      name: "mirror_widget_state_set",
      description:
        "Write one JSON state value for a persistent mirror tracker/widget. Then call update_mirror_content when its visible projection also needs to change.",
      inputSchema: StateKeyInput.extend({
        value: z.unknown(),
        value_type: z.enum(["json", "string", "number", "boolean", "datetime"]).default("json"),
      }),
      handler: async ({ widget_id, key, value, value_type }) => {
        withStore((store) => store.setWidgetState(widget_id, key, value, value_type));
        return { content: [{ type: "text", text: `saved ${widget_id}.${key}` }] };
      },
    },
    {
      name: "list_mirror_mutations",
      description:
        "Read the recent bounded mirror mutation audit trail for diagnosis or undo planning.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(25),
      }),
      handler: async ({ limit }) => {
        const rows = withStore((store) => store.listAudit(limit));
        return {
          content: [
            {
              type: "text",
              text:
                rows.length === 0
                  ? "(no mutations)"
                  : rows
                      .map(
                        (row) =>
                          `${row.id} r${row.revision} ${row.action}${row.targetId ? ` ${row.targetId}` : ""} ${new Date(row.createdAtMs).toISOString()}`,
                      )
                      .join("\n"),
            },
          ],
        };
      },
    },
  ];
}
