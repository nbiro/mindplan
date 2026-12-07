/**
 * MCP tool definitions owned by i-browse-graph: `get_mindplan_graph` (SPEC §9.3). if-mcp-tools
 * mounts them with the shared envelope.
 */

import { z } from "zod";
import { CHANGE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { EDGE_TYPES, NODE_TYPES } from "../../foundations/f-domain-model/types.js";
import { GRAPH_NODE_FIELDS, GRAPH_NODE_STATES, GRAPH_PAGE_DEFAULT, GRAPH_PAGE_MAX, getMindPlanGraph } from "./handlers.js";

const oneOrMany = <T extends z.ZodTypeAny>(item: T) => z.union([item, z.array(item).min(1)]);

/** The MCP tools i-browse-graph owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "get_mindplan_graph",
    {
      kind: "read",
      title: "Get the graph",
      description:
        "Call for the graph's nodes and edges, or a filtered slice of them (by type, state, or change). Returns one page sorted by id, with the edges whose source is in the page and next_offset while nodes remain. fields: [\"decisions\"] lists decisions.",
      inputSchema: {
        type: oneOrMany(z.enum(NODE_TYPES)).optional().describe("Only these node types."),
        state: oneOrMany(z.enum(GRAPH_NODE_STATES)).optional().describe("Only nodes in these states."),
        change: CHANGE_ID.optional().describe("Only the members of this change."),
        fields: z.array(z.enum(GRAPH_NODE_FIELDS)).optional().describe("Node fields to return (id always)."),
        include_superseded: z.boolean().optional().describe("With decisions in fields: include superseded ones."),
        edges: z.union([z.boolean(), z.array(z.enum(EDGE_TYPES))]).optional().describe("true (default), false, or edge types to keep."),
        limit: z.number().int().min(1).max(GRAPH_PAGE_MAX).optional().describe(`Nodes per page (default ${GRAPH_PAGE_DEFAULT}).`),
        offset: z.number().int().min(0).optional().describe("First node index (default 0)."),
      },
    },
    (args) => getMindPlanGraph(args as never)
  ),
];
