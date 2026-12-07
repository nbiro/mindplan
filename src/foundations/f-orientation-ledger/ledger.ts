/**
 * Session memory for the gates (SPEC §9.2), kept per server process and per project root:
 * - which version of the project rules reached the session (the project rules gate);
 * - which text of each node's own rules reached the session (the orientation gate, for nodes that
 *   have rules; nothing is inherited, SPEC §3.5);
 * - which `Blocked: Reopen` refusals the session received (`open_next` accepts `force` only after
 *   one, SPEC §4.5).
 * The CLI never enables it (it has no session).
 */

import { createHash } from "crypto";
import type { MindPlanNode } from "../f-domain-model/types.js";
import { resolveProjectRoot, rootKey } from "../f-source-index/root-scope.js";

let enabled = false;

/** Turn the gates on for this process (the MCP server does, unless `MINDPLAN_ORIENT_GATE=off`). */
export function enableOrientationGate(): void {
  enabled = process.env.MINDPLAN_ORIENT_GATE !== "off";
}

/** Whether writes are gated in this process. */
export function orientationGateEnabled(): boolean {
  return enabled;
}

/** Keyed by project root: the rules_version last served there in this session. */
const servedRules = new Map<string, string>();
/** Keyed by project root + node id: the tag of the node's rules text this session received. */
const nodeRulesSent = new Map<string, string>();
/** Keyed by project root + node id + change: the Reopen refusals this session received. */
const reopenRefused = new Set<string>();

/** Forget everything (tests). */
export function resetOrientationLedger(): void {
  servedRules.clear();
  nodeRulesSent.clear();
  reopenRefused.clear();
}

function rootPrefix(): string {
  return rootKey(resolveProjectRoot());
}

// ---------------------------------------------------------------------------
// Project rules
// ---------------------------------------------------------------------------

/** The project rules as callers load them (`loadProjectBrief` + `rulesVersion`). */
export type ProjectRulesBrief = { path: string | null; rules: string; rules_version: string };

/** Record that the project rules at this version reached the agent. */
export function recordProjectRulesServed(version: string): void {
  servedRules.set(rootPrefix(), version);
}

/** Why the project rules gate would fail: never served, or changed since; null when current or the gate is off. */
export function projectRulesGap(version: string): "unserved" | "changed" | null {
  if (!enabled) return null;
  const served = servedRules.get(rootPrefix());
  if (served === undefined) return "unserved";
  return served === version ? null : "changed";
}

/** `{ project_rules }` when the rules are missing from this session or changed (and records them), else `{}`. */
export function pushProjectRules(brief: ProjectRulesBrief): { project_rules?: ProjectRulesBrief } {
  if (projectRulesGap(brief.rules_version) === null) return {};
  recordProjectRulesServed(brief.rules_version);
  return { project_rules: brief };
}

/** Blocked: Rules unless the project rules reached this session at their current version. */
export function assertProjectRulesServed(version: string, tool: string): void {
  const gap = projectRulesGap(version);
  if (gap === "unserved") {
    throw new Error(
      `Blocked: Rules: ${tool} acts before the project rules reached you in this session. Call get_project, read the rules, then retry.`
    );
  }
  if (gap === "changed") {
    throw new Error(`Blocked: Rules: the project rules changed since they reached you. Call get_project, read them, then retry ${tool}.`);
  }
}

// ---------------------------------------------------------------------------
// Node rules
// ---------------------------------------------------------------------------

/** The tag of one node's rules text. */
export function ruleTextTag(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Record that these nodes' own rules, at their current text, reached the agent. */
export function recordNodeRulesSent(nodes: Pick<MindPlanNode, "id" | "rules">[]): void {
  const root = rootPrefix();
  for (const n of nodes) nodeRulesSent.set(`${root}\0${n.id}`, ruleTextTag(n.rules ?? ""));
}

/**
 * Why a write on `node` is not allowed yet, or null: a node with rules whose current text has not
 * reached this session (`unfetched`, or `rules_changed` since it did). A node with no rules is never
 * gated.
 */
export function orientationGap(node: Pick<MindPlanNode, "id" | "rules">): "unfetched" | "rules_changed" | null {
  if (!enabled || !node.rules) return null;
  const sent = nodeRulesSent.get(`${rootPrefix()}\0${node.id}`);
  if (sent === undefined) return "unfetched";
  return sent === ruleTextTag(node.rules) ? null : "rules_changed";
}

// ---------------------------------------------------------------------------
// Reopen refusals
// ---------------------------------------------------------------------------

/** Record that this session received `Blocked: Reopen` for `nodeId` under `change`. */
export function recordReopenRefused(nodeId: string, change: string): void {
  reopenRefused.add(`${rootPrefix()}\0${nodeId}\0${change}`);
}

/** Whether `force` is accepted: the refusal was received, or the gates are off. */
export function reopenRefusalSeen(nodeId: string, change: string): boolean {
  return !enabled || reopenRefused.has(`${rootPrefix()}\0${nodeId}\0${change}`);
}
