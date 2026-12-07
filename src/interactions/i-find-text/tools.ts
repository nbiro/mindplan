/**
 * MCP tool definitions owned by i-find-text: `search_graph` (SPEC §9.3). if-mcp-tools mounts them
 * with the shared envelope.
 */

import { z } from "zod";
import { NODE_TYPES } from "../../foundations/f-domain-model/types.js";
import { CHANGE_ID, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { MAX_SEARCH_GRAPH_LIMIT, findOwner, searchGraph } from "./handlers.js";

/** The MCP tools i-find-text owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "search_graph",
    {
      kind: "read",
      title: "Search node text, or find a file's owner",
      description:
        "Call to find which nodes mention something, to get exact text for a replace edit (with node_id: each match has a unique snippet), or to find the node that owns a file (path). Returns matching lines, or { path, owner_id, owner_state, claim }.",
      inputSchema: {
        text: z.string().min(1).optional().describe("Text to find, line by line; case-insensitive substring by default."),
        regex: z.boolean().optional().describe("Treat text as a JavaScript regular expression."),
        case_sensitive: z.boolean().optional().describe("Match case exactly."),
        type: z.enum(NODE_TYPES).optional().describe("Only nodes of this type."),
        node_id: NODE_ID.optional().describe("Search only this node; matches then carry a unique snippet."),
        change: CHANGE_ID.optional().describe("Which open revision to search."),
        limit: z.number().int().min(1).max(MAX_SEARCH_GRAPH_LIMIT).optional().describe("Max matching lines (default 30)."),
        path: z.string().min(1).optional().describe("A repo-relative file path: return its owner instead."),
      },
    },
    ({ text, regex, case_sensitive, type, node_id, change, limit, path }) => {
      if (path !== undefined) return findOwner({ path });
      if (text === undefined) throw new Error("Blocked: search_graph needs text or path.");
      return searchGraph({ text, regex, case_sensitive, type, node_id, change, limit });
    }
  ),
];
