/**
 * MCP tool definitions owned by i-edit-territory: `patch_node_territory` (SPEC §9.4).
 * if-mcp-tools mounts them with the shared envelope.
 */

import { z } from "zod";
import { FOUNDATION_ROLES } from "../../foundations/f-domain-model/types.js";
import { ALIASES, CHANGE_ARG, CHANGE_ID, CHANGE_REF, NODE_ID, defineTool, type ToolDef } from "../../foundations/f-tool-kit/tool.js";
import { MAX_REPLACE_ENTRIES } from "../../foundations/f-territory-store/store.js";
import { patchNodeTerritory } from "./handlers.js";

const REPLACE = z.object({
  find: z.string().min(1).describe("Exact text, unique in the body unless all."),
  with: z.string(),
  all: z.boolean().optional(),
});

const TOGGLE = z.object({
  id: z.string().min(1).optional(),
  contains: z.string().min(1).optional().describe("The item's exact text."),
  checked: z.boolean().optional(),
  note: z.string().optional(),
  not_applicable: z.string().optional().describe("Close as not applicable, with the reason."),
  all: z.boolean().optional(),
});

/** The MCP tools i-edit-territory owns; if-mcp-tools mounts them. */
export const TOOLS: ToolDef[] = [
  defineTool(
    "patch_node_territory",
    {
      kind: "write",
      title: "Write a node's text",
      description:
        "Call to write a node's text or checklist, set its rules or aliases, fix wording on a shipped node (reason: \"text\"), or confirm that a change touched shipped nodes' files without changing their behavior (confirm).",
      inputSchema: {
        node_id: NODE_ID.optional(),
        node_ids: z.array(NODE_ID).min(1).optional().describe("With confirm: several nodes."),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        role: z.enum(FOUNDATION_ROLES).optional(),
        body: z.string().optional().describe("The whole body below the frontmatter."),
        section: z.string().min(1).optional().describe('One section to rewrite, e.g. "## Behavior"; needs text.'),
        text: z.string().optional(),
        replace: z.union([REPLACE, z.array(REPLACE).min(1).max(MAX_REPLACE_ENTRIES)]).optional(),
        add_checklist_items: z
          .array(z.object({ text: z.string().min(1), id: z.string().min(1).optional() }))
          .optional()
          .describe("Unticked items to append."),
        toggle_checkboxes: z.array(TOGGLE).optional().describe("Tick or untick items by id or exact text."),
        change: CHANGE_ARG,
        change_ref: CHANGE_REF,
        aliases: ALIASES,
        rules: z.string().optional().describe("Replaces the node's ## Rules; \"\" clears them. Written to the live node at once, also while a revision is open: rules are not part of a revision."),
        reason: z.literal("text").optional().describe("A wording fix written in place on a shipped node."),
        confirm: z
          .object({ change: CHANGE_ID, note: z.string().min(1) })
          .optional()
          .describe("The change touched these shipped nodes' files and left their behavior as it was."),
      },
    },
    (args) => patchNodeTerritory(args)
  ),
];
