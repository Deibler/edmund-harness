import { z } from "zod";
import { chipInCovers, chipInOff, setChipInOff } from "../../gating/chip-in.ts";
import { type SessionKey, isGroupSession } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const SetChipInInput = z
  .object({
    enabled: z
      .boolean()
      .describe("false: stay out of this group unless spoken to. true: undo that."),
  })
  .strict();

/** This group's own switch for chipping in (gating/chip-in.ts). Only where the
 *  operator turned the feature on: elsewhere there is nothing to switch. */
export function chipInTools(ctx: ToolContext): ToolDef[] {
  if (!isGroupSession(ctx.sessionKey as SessionKey)) return [];
  const chat = ctx.chatGuids.find((g) => chipInCovers(ctx.config, g));
  if (!chat) return [];
  return [
    {
      name: "set_chip_in",
      description:
        "Whether you join this group's conversations when nobody has said your name. Call it with enabled=false the moment anyone here minds you doing that ('nobody asked you', 'stop butting in'), said outright or as a joke that isn't one, and don't argue. enabled=true only when somebody here asks for it back. It covers this group only, and only joining in uninvited: you still answer when spoken to, and messages you start on a schedule are a separate setting (`set_brown_nose`).",
      inputSchema: SetChipInInput,
      handler: ({ enabled }) => {
        setChipInOff(ctx.dataDir, chat, !enabled);
        const off = chipInOff(ctx.dataDir, chat);
        return {
          content: [
            {
              type: "text",
              text: off
                ? "Off for this group from now on. You are only woken here when somebody speaks to you."
                : "On for this group again.",
            },
          ],
        };
      },
    },
  ];
}
