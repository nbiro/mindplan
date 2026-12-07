/**
 * MCP tool definitions owned by i-check-integrity: `run_check` (SPEC §9.3). if-mcp-tools mounts
 * them with the shared envelope.
 */

import { z } from "zod";
import { defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { runCheckHandler } from "./check.js";

/** The MCP tools i-check-integrity owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "run_check",
    {
      kind: "read",
      gate: false,
      title: "Run the integrity check",
      description:
        "Call before moving a plan to ready, before ship, and before saying the work is done. Checks owners, imports, and that changed shipped code is recorded on its node. Returns { ok, base, failures, warnings, info, tests }.",
      inputSchema: {
        base: z.string().min(1).optional().describe("The branch to compare with. Default: the closest branch in config base, else the default branch."),
      },
    },
    ({ base }) => runCheckHandler({ base })
  ),
];
