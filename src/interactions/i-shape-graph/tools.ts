/**
 * MCP tool definitions owned by i-shape-graph: `create_node` and `link_nodes` (SPEC §9.4).
 * if-mcp-tools mounts them with the shared envelope.
 */

import { z } from "zod";
import { EDGE_TYPES, FOUNDATION_ROLES, NODE_TYPES } from "../../foundations/f-domain-model/types.js";
import { ALIASES, CHANGE_ID, CHANGE_REF, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { MAX_BATCH_EDGES, createNode, linkNodes } from "./handlers.js";

const EDGE_TYPE = z.enum(EDGE_TYPES);

/** The MCP tools i-shape-graph owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "create_node",
    {
      kind: "write",
      title: "Create a node",
      description:
        "Call when no existing node fits, before any code for the new behavior. Creates a Capability, Interaction, Interface, Foundation (role required), or Bug in draft, with its outgoing edges. Returns { node_id, shape, changed_files }.",
      inputSchema: {
        id: NODE_ID.describe("A unique slug, e.g. i-split-check."),
        type: z.enum(NODE_TYPES),
        title: z.string().min(1).describe("Stable name: a verb phrase for an Interaction."),
        description: z.string().describe("What it does now, at most 300 characters."),
        role: z.enum(FOUNDATION_ROLES).optional().describe("Required for a Foundation."),
        change: CHANGE_ID.optional().describe("The change id this node belongs to."),
        change_ref: CHANGE_REF,
        aliases: ALIASES,
        edges: z
          .array(z.object({ edge_type: EDGE_TYPE, target_id: NODE_ID }))
          .max(MAX_BATCH_EDGES)
          .optional()
          .describe("The new node's outgoing edges, written all or none."),
      },
    },
    (args) => createNode(args)
  ),
  defineTool(
    "link_nodes",
    {
      kind: "destructive",
      title: "Add or remove edges",
      description:
        "Call to add or remove edges between existing nodes, one or a batch (all or none). An edge on a shipped node needs change: it goes into that change's revision, opened as a draft when missing.",
      inputSchema: {
        source_id: NODE_ID.optional(),
        target_id: NODE_ID.optional(),
        edge_type: EDGE_TYPE.optional(),
        remove: z.boolean().optional().describe("Remove the edge instead of adding it."),
        edges: z
          .array(z.object({ source_id: NODE_ID, target_id: NODE_ID, edge_type: EDGE_TYPE, remove: z.boolean().optional() }))
          .min(1)
          .max(MAX_BATCH_EDGES)
          .optional()
          .describe("Several edges in one call."),
        change: CHANGE_ID.optional().describe("On a shipped source: the change whose revision takes the edge."),
      },
    },
    (args) => linkNodes(args)
  ),
];
