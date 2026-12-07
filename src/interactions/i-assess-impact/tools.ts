/**
 * MCP tool definitions owned by i-assess-impact: `get_blast_radius` (SPEC §9.3). if-mcp-tools mounts
 * them with the shared envelope.
 */

import { z } from "zod";
import { CHANGE_ID, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { getBlastRadius } from "./handlers.js";
import { BLAST_DETAILS } from "../../foundations/f-plan-views/views.js";

/** The MCP tools i-assess-impact owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "get_blast_radius",
    {
      kind: "read",
      title: "Get blast radius",
      description:
        "Call before changing a shipped node, and to learn which tests a change reaches. Returns the transitive dependents by type, capabilities at risk, the most depended-on dependents, the linked tests to run, and decision ids; with change, the merged reach plus new_nodes and revised.",
      inputSchema: {
        node_id: NODE_ID.optional().describe("The node whose dependents to find. Or pass change."),
        change: CHANGE_ID.optional().describe("A change id: alone, every member merged; with node_id, that node's revision of it."),
        include_retired: z.boolean().optional().describe("Include cancelled and deprecated nodes."),
        detail: z.enum(BLAST_DETAILS).optional().describe("summary (default) or full: every dependent with its distance and files by owner."),
      },
    },
    ({ node_id, change, include_retired, detail }) => getBlastRadius({ node_id, change, include_retired, detail })
  ),
];
