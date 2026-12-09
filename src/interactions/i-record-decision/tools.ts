/**
 * MCP tool definitions owned by i-record-decision: `record_decision` (SPEC §9.4). if-mcp-tools
 * mounts them with the shared envelope.
 */

import { z } from "zod";
import { CHANGE_ID, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { recordDecision } from "./handlers.js";

/** The MCP tools i-record-decision owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "record_decision",
    {
      kind: "write",
      title: "Record a decision",
      description:
        "Call when you choose between viable designs, on the node the choice shapes: what was chosen, the alternative that lost, and why. To change a decision, supersede it; while its change is still open, the same id rewrites it. Returns { node_id, id, changed_files }.",
      inputSchema: {
        node_id: NODE_ID.describe("The node the choice shapes (not a Bug)."),
        decision: z.string().min(1).describe("One sentence: what was chosen."),
        alternatives: z.array(z.string().min(1)).min(1).describe("What else was considered, one line each, with why it lost."),
        why: z.string().min(1).describe("The constraint or trade-off that decided it."),
        consequences: z.string().optional().describe("What it makes harder or forbids."),
        id: z.string().regex(/^d-[a-z0-9][a-z0-9-_]*$/).optional().describe("Stable id; generated when omitted. The id of a decision of this node whose change is still open rewrites that decision."),
        change: CHANGE_ID.optional().describe("The change it is recorded under."),
        nodes: z.array(z.string().min(1)).optional().describe("Every other node the one decision shapes."),
        supersedes: z.string().optional().describe("Id of the decision this one replaces."),
      },
    },
    (args) => recordDecision(args)
  ),
];
