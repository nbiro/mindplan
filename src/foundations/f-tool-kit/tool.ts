/**
 * Tool kit — what an action needs to define its MCP tools: the tool kind (which drives annotations),
 * the config shape, `defineTool`, and the schema fragments several actions share. The entry point
 * (if-mcp-tools) mounts the definitions; owned by f-tool-kit.
 */

import type { ShapeOutput, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod";

/**
 * What a tool does to the graph (SPEC §9.1 Annotations): `read` changes nothing; `destructive` can
 * remove data or edges no undo restores; `write` is every other tool.
 */
export type ToolKind = "read" | "write" | "destructive";

/** Most characters a tool description may hold (SPEC §9.1). */
export const DESCRIPTION_MAX = 300;

export type ToolConfig<Args extends ZodRawShapeCompat> = {
  kind: ToolKind;
  title: string;
  description: string;
  inputSchema: Args;
  /**
   * `false` for tools that answer before the graph is set up or migrated (get_project, get_spec,
   * run_check, setup_project); every other tool passes the version gate before its handler.
   */
  gate?: boolean;
};

/** One tool an action defines: its name, config, and handler. */
export type ToolDef = {
  name: string;
  config: ToolConfig<ZodRawShapeCompat>;
  handler: (args: never) => unknown;
};

/** A tool definition with its handler typed from its input schema. */
export function defineTool<Args extends ZodRawShapeCompat>(
  name: string,
  config: ToolConfig<Args>,
  handler: (args: ShapeOutput<Args>) => unknown
): ToolDef {
  return { name, config: config as ToolConfig<ZodRawShapeCompat>, handler: handler as (args: never) => unknown };
}

export const NODE_ID = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "ids must be kebab_case/slug style: lowercase letters, digits, - and _");

export const CHANGE_ID = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "change ids are slugs: lowercase letters, digits, - and _");

/** Which open revision of a shipped node a call acts on (resolveRevisionChange). */
export const CHANGE_ARG = CHANGE_ID.optional().describe(
  "Which open revision (change id). Optional when the node has at most one. On a node that has not shipped, sets its change id."
);

export const CHANGE_REF = z.string().optional().describe("Branch name or PR URL for the change. Empty string clears it.");

/** Search aliases: the words people will use for a node that its text does not contain. */
export const ALIASES = z
  .array(z.string().min(1).max(60))
  .max(20)
  .optional()
  .describe("Search aliases (synonyms, users' words, other languages). Replaces the list; [] clears it.");

/** One level-2 section of a returned body. */
export const SECTION_READ = z
  .string()
  .min(1)
  .optional()
  .describe('Return only this section of the body, e.g. "## Behavior".');
