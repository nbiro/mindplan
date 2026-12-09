/**
 * MCP tool definitions owned by i-edit-brief: `patch_project` (SPEC §9.4). if-mcp-tools mounts
 * them with the shared envelope.
 */

import { z } from "zod";
import { defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { patchProject } from "./handlers.js";

const GLOBS = z.array(z.string().min(1));

/** The MCP tools i-edit-brief owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "patch_project",
    {
      kind: "write",
      title: "Edit the project brief or config",
      description:
        "Call when the product summary, a standing rule for all work, or a setting changes, and to record code that predates the graph as unmapped. Writes mindplan/project.md, mindplan/config.json, and mindplan/unmapped.txt. A rule about one node belongs on that node instead.",
      inputSchema: {
        description: z.string().optional().describe("Replaces the product description."),
        rules: z
          .object({
            add: z.array(z.string().min(1)).optional(),
            remove: z.array(z.string().min(1)).optional().describe("By the rule's text, or a fragment matching exactly one."),
            replace: z.string().optional().describe("The whole rules text."),
          })
          .optional(),
        config: z
          .object({
            sources: GLOBS.optional(),
            exclude: GLOBS.optional(),
            base: z.array(z.string().min(1)).optional().describe("The branches work is developed against."),
            decisions: z.object({ blast_radius: z.number().int().min(0).optional(), schema_files: GLOBS.optional() }).optional(),
            shape: z.object({ body_budget: z.number().int().positive().optional() }).optional(),
            rule_checks: z.object({ commands: z.enum(["off", "local", "always"]).optional() }).optional(),
          })
          .optional(),
        unmapped: z
          .literal("record")
          .optional()
          .describe("Rewrites the list of source files no node describes yet: every file with no shipped owner that the base branch already had."),
      },
    },
    (args) => patchProject(args)
  ),
];
