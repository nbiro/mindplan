/**
 * MCP tool definitions owned by i-orient-plan: `orient_for_work` (SPEC §9.3). if-mcp-tools mounts
 * them with the shared envelope.
 */

import { z } from "zod";
import { NODE_TYPES } from "../../foundations/f-domain-model/types.js";
import { CHANGE_ID, NODE_ID, SECTION_READ, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { MAX_ORIENT_LIMIT, MAX_ORIENT_NODES, orientForWork } from "./handlers.js";

/** The MCP tools i-orient-plan owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "orient_for_work",
    {
      kind: "read",
      title: "Orient on the graph",
      description:
        "Call to find where work lands and to read a node before working on it. No argument: the Capabilities. query: ranked rows. node_id: that node only (body, rules, files, tests, decisions, one-line links). node_ids: several nodes lean, plus one section each. change: its members.",
      inputSchema: {
        query: z.string().optional().describe("Free text to rank nodes by."),
        type: z.enum(NODE_TYPES).optional().describe("With query: only this node type."),
        area: NODE_ID.optional().describe("With query: a Capability id; rank only its members."),
        limit: z.number().int().min(1).max(MAX_ORIENT_LIMIT).optional().describe("With query: max rows (default 8)."),
        node_id: NODE_ID.optional().describe("Read this node."),
        change: CHANGE_ID.optional().describe("Alone: the change's members. With node_id: its revision of that change."),
        section: SECTION_READ,
        include_superseded: z.boolean().optional().describe("Also return superseded decisions."),
        node_ids: z.array(NODE_ID).min(1).max(MAX_ORIENT_NODES).optional().describe("Read several nodes lean: id, type, state, title, description, rules, decision count; with section, that section of each."),
        sections: z.array(z.enum(["rules"])).optional().describe('With node_ids: ["rules"] returns only their rules.'),
      },
    },
    (args) => orientForWork(args)
  ),
];
