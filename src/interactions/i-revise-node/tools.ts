/**
 * MCP tool definitions owned by i-revise-node: `open_next` (SPEC §9.4). if-mcp-tools mounts them.
 */

import { z } from "zod";
import { CHANGE_ID, CHANGE_REF, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { OPEN_NEXT_BATCH_MAX, openNext } from "./handlers.js";

/** The MCP tools i-revise-node owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "open_next",
    {
      kind: "write",
      title: "Reopen a shipped node",
      description:
        "Call when a shipped node's behavior must change. Reopening is the exception: a new node that depends on it is preferred. Refused first with each node's history; retry with force and why. node_ids reopens several at once.",
      inputSchema: {
        node_id: NODE_ID.optional().describe("The shipped Foundation, Interaction, or Interface."),
        node_ids: z
          .array(NODE_ID)
          .min(1)
          .max(OPEN_NEXT_BATCH_MAX)
          .optional()
          .describe("Instead of node_id: several shipped nodes of this change, refused once together and opened together with one why."),
        change: CHANGE_ID.describe("The change id this revision belongs to."),
        change_ref: CHANGE_REF,
        title: z.string().min(1).optional().describe("The revision's title, when it changes."),
        description: z.string().optional().describe("The revision's description, when it changes."),
        force: z.boolean().optional().describe("Open it after the refusal was read."),
        why: z.string().optional().describe("With force: one sentence, at most 200 characters, saying why this node must change."),
      },
    },
    (args) => openNext(args)
  ),
];
