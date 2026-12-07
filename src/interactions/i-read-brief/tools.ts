/**
 * MCP tool definitions owned by i-read-brief: `get_project` and `get_spec` (SPEC §9.3).
 * if-mcp-tools mounts them with the shared envelope.
 */

import { z } from "zod";
import { defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { getProject } from "./handlers.js";
import { getSpec } from "./spec.js";

/** The MCP tools i-read-brief owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "get_project",
    {
      kind: "read",
      gate: false,
      title: "Get the project brief",
      description:
        "Call before the first answer or code change in a session, and again after a context summary. Returns the playbook, the product description, the project rules with rules_version, and a version notice when the graph needs setup.",
      inputSchema: {
        rules_only: z.boolean().optional().describe("Return only { path, rules, rules_version }."),
      },
    },
    ({ rules_only }) => getProject({ rules_only })
  ),
  defineTool(
    "get_spec",
    {
      kind: "read",
      gate: false,
      title: "Read the specification or a skill",
      description:
        "Call for a specific MindPlan rule instead of guessing or retrying. Returns one SPEC section by topic id (concepts, glossary, lifecycle, revisions, refactoring, check, …), a tool's entry by tool name, or a skill with skill:<name>. No topic lists them.",
      inputSchema: {
        topic: z.string().min(1).optional().describe("A topic id, a tool name, or skill:<name>. Omit to list them."),
        file: z.string().min(1).optional().describe("A supporting file of the skill named in topic."),
      },
    },
    ({ topic, file }) => getSpec({ topic, file })
  ),
];
