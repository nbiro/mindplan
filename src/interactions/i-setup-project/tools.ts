/**
 * MCP tool definitions owned by i-setup-project: `setup_project` (SPEC §9.4). if-mcp-tools mounts
 * them with the shared envelope.
 */

import { z } from "zod";
import { defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { setupProject } from "./handlers.js";

/** The MCP tools i-setup-project owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "setup_project",
    {
      kind: "write",
      gate: false,
      title: "Set up or migrate MindPlan",
      description:
        "Call when get_project or a Blocked: Version names it, or the user asks to set up MindPlan. Creates mindplan/, or migrates a graph from the previous release. Returns { created, migrated?, changed_files, pointer, guide }.",
      inputSchema: {
        ci: z.enum(["github"]).optional().describe("Also write the optional GitHub workflow that runs the check on pull requests."),
        install_hook: z.boolean().optional().describe("Also add the Claude Code hooks to .claude/settings.json (for projects without the plugin)."),
      },
    },
    ({ ci, install_hook }) => setupProject({ ci, install_hook })
  ),
];
