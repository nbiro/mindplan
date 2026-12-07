/**
 * MCP tool definitions owned by i-change-status: `update_node_status` (SPEC §9.4). if-mcp-tools
 * mounts them. `forceUnship` is the CLI's (SPEC §10), not a tool.
 */

import { z } from "zod";
import { CHANGE_ID, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { STATUS_SCOPES, updateNodeStatus } from "./handlers.js";

/** The MCP tools i-change-status owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "update_node_status",
    {
      kind: "destructive",
      title: "Move, ship, or discard",
      description:
        "Call to move nodes along a pipeline, to ship, or to discard a revision or a whole change. Build: draft, ready, in-progress, ship. Bug: open, triaged, fixing, resolved. One node, a batch, or a whole change in one validated walk.",
      inputSchema: {
        node_id: NODE_ID.optional().describe("One node to move."),
        new_status: z
          .string()
          .optional()
          .describe("draft, ready, in-progress, ship, cancelled, deprecated, discard; Bugs: open, triaged, fixing, resolved, wontfix."),
        change: CHANGE_ID.optional().describe("Which revision moves; with scope \"change\", the change walked."),
        revisions: z
          .array(z.object({ node_id: NODE_ID, new_status: z.string(), change: CHANGE_ID.optional() }))
          .min(1)
          .optional()
          .describe("A batch: every item is tried; blocked ones stay put."),
        scope: z.enum(STATUS_SCOPES).optional().describe("Walk many nodes to new_status in one all-or-nothing call."),
        nodes: z.array(NODE_ID).min(1).optional().describe("With scope \"change\": walk only these members."),
        skip_blocked: z.boolean().optional().describe("With scope: move every node that passes, list the rest."),
        dry_run: z.boolean().optional().describe("Validate and return the plan; write nothing."),
      },
    },
    (args) => updateNodeStatus(args)
  ),
];
