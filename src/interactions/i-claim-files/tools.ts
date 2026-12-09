/**
 * MCP tool definitions owned by i-claim-files: `set_implementation_files` (SPEC §9.4).
 * if-mcp-tools mounts them with the shared envelope.
 */

import { z } from "zod";
import { CHANGE_ARG, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { setImplementationFiles } from "./handlers.js";

const PATHS = z.array(z.string().min(1));

/** The MCP tools i-claim-files owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "set_implementation_files",
    {
      kind: "write",
      title: "Claim files and link tests",
      description:
        "Call before writing a file the node does not claim yet, to link the tests that verify a node, and to record its known import violations. Claims are files, folders ending in /, or globs. A shipped node with no open revision may only add files in a folder it already owns.",
      inputSchema: {
        node_id: NODE_ID,
        change: CHANGE_ARG,
        add: PATHS.optional().describe("Entries to claim."),
        remove: PATHS.optional().describe("Entries to drop."),
        files: PATHS.optional().describe("The whole claim list; needs replace: true."),
        replace: z.boolean().optional(),
        tests_add: PATHS.optional().describe("Test files, folders, or globs to link."),
        tests_remove: PATHS.optional().describe("Test links to drop."),
        attributed: PATHS.optional().describe("Exact files the node adds in another node's folder."),
        known_violations: z
          .literal("record")
          .optional()
          .describe("Alone in a call: lists the node's import violations that the base branch already had as known, and drops its entries that no longer break a rule."),
      },
    },
    (args) => setImplementationFiles(args)
  ),
];
