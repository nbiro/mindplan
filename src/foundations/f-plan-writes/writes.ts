/**
 * Plan writes — the plumbing every graph-write action shares: the project rules and orientation
 * gates (SPEC §9.2), the small write result (state, open revisions, changed_files, readiness reset),
 * stability sync, and the persisted map refresh. Owned by f-plan-writes.
 */

import { rulesVersion } from "../../foundations/f-plan-views/views.js";
import { loadProjectBrief } from "../../foundations/f-territory-store/project.js";
import type { MindPlanGraph, MindPlanNode } from "../../foundations/f-domain-model/types.js";
import { revisionFor } from "../../foundations/f-revision-model/index.js";
import { writeRevisionState } from "../../foundations/f-territory-store/revisions.js";
import { MAP_REL } from "../../foundations/f-source-index/git.js";
import { loadGraph, markdownRelativePath, patchFrontmatter, type TerritorySlot } from "../../foundations/f-territory-store/store.js";
import { findNode } from "../../foundations/f-compiler-rules/rules.js";
import { persistMindPlanMap } from "../../foundations/f-view-projection/view.js";
import {
  assertProjectRulesServed,
  orientationGap,
  orientationGateEnabled,
  pushProjectRules,
  recordNodeRulesSent,
} from "../../foundations/f-orientation-ledger/ledger.js";

/**
 * Blocked: Orientation for every node of `ids` that has rules of its own whose current text has not
 * reached this session (SPEC §9.2). A node with no rules, an unknown id, and a session with the gate
 * off pass.
 */
export function gateWrite(graph: MindPlanGraph | null, ids: string[], tool: string): void {
  if (!orientationGateEnabled()) return;
  const g = graph ?? loadGraph();
  const gaps: { id: string; gap: "unfetched" | "rules_changed" }[] = [];
  for (const id of [...new Set(ids)]) {
    const node = g.nodes.find((n) => n.id === id);
    if (!node) continue;
    const gap = orientationGap(node);
    if (gap) gaps.push({ id, gap });
  }
  if (gaps.length === 0) return;
  if (gaps.length === 1) {
    const { id, gap } = gaps[0];
    throw new Error(
      `Blocked: Orientation: ${tool} acts on "${id}" before its rules reached you` +
        `${gap === "rules_changed" ? " (they changed since)" : ""}. Call orient_for_work({ node_ids: ["${id}"], sections: ["rules"] }), read its rules, then retry.`
    );
  }
  const list = gaps.map((g2) => `"${g2.id}"${g2.gap === "rules_changed" ? " (rules changed since)" : ""}`).join(", ");
  throw new Error(
    `Blocked: Orientation: ${tool} acts on nodes whose rules have not reached you: ${list}. ` +
      `Call orient_for_work({ node_ids: [${gaps.map((g2) => `"${g2.id}"`).join(", ")}], sections: ["rules"] }), read their rules, then retry.`
  );
}

/** The author of a node's rules holds the text it just wrote: record it as delivered to this session. */
export function recordRulesWritten(node: Pick<MindPlanNode, "id" | "rules">): void {
  if (orientationGateEnabled()) recordNodeRulesSent([node]);
}

/** The project rules as `{ path, rules, rules_version }` (mindplan/project.md). */
function projectRulesBrief(): { path: string | null; rules: string; rules_version: string } {
  const brief = loadProjectBrief();
  return { path: brief.path, rules: brief.rules, rules_version: rulesVersion(brief.rules) };
}

/** Blocked: Rules unless the project rules reached this session at their current version. */
export function projectRulesGate(tool: string): void {
  if (!orientationGateEnabled()) return;
  assertProjectRulesServed(projectRulesBrief().rules_version, tool);
}

/** `{ project_rules }` when the rules are missing from this session or changed since; else `{}`. */
export function projectRulesPush(): Record<string, unknown> {
  if (!orientationGateEnabled()) return {};
  return pushProjectRules(projectRulesBrief());
}

/** Persist recomputed states. Returns each node's live path. */
export function syncNodes(nodes: MindPlanNode[]): string[] {
  const paths: string[] = [];
  for (const n of nodes) {
    patchFrontmatter(n);
    paths.push(territoryPath(n));
  }
  return paths;
}

/** Repo-relative path of a node's live or revision territory MDX. */
export function territoryPath(node: Pick<MindPlanNode, "id" | "type">, slot: TerritorySlot = "current"): string {
  return markdownRelativePath(node, slot);
}

/** Deduplicate changed paths (null: nothing written); the derived map is never listed. */
export function changedFiles(paths: (string | null)[]): string[] {
  return [...new Set(paths.filter((p): p is string => Boolean(p) && p !== MAP_REL))];
}

/** Reload territory after a successful mutation and refresh `mindplan/map.md`. */
export function refreshPersistedMap(): void {
  persistMindPlanMap(loadGraph());
}

/** One line per open revision of `node` in a write result. */
export function revisionSummaries(node: MindPlanNode): { change: string; state: string; live_changed?: string[] }[] {
  return (node.open_revisions ?? []).map((r) => ({
    change: r.change,
    state: r.state,
    ...(r.live_changed.length ? { live_changed: [...r.live_changed] } : {}),
  }));
}

/** Default write tail (SPEC §9.1 Write results): the node's live state and its open revisions. */
export function mutationTail(graph: MindPlanGraph, nodeId: string): Record<string, unknown> {
  const node = findNode(graph, nodeId);
  const tail: Record<string, unknown> = { state: node.state };
  const open = revisionSummaries(node);
  if (open.length > 0) tail.revisions = open;
  return tail;
}

/** What a readiness reset reports: the slot (and, for a revision, its change) that left `ready`. */
export type ReadinessReset = { slot: TerritorySlot; change?: string; from: "ready"; to: "draft"; note: string };

export const READINESS_NOTE = "This slot was ready; a contract write sent it back to draft. Review it and move it to ready again.";

/** Report a readiness reset the store made during a contract write (`demoteReadySlot`). */
export function readinessResult(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot,
  demoted: boolean
): { reset: ReadinessReset | null; files: string[] } {
  if (!demoted) return { reset: null, files: [] };
  refreshPersistedMap();
  return { reset: { slot, from: "ready", to: "draft", note: READINESS_NOTE }, files: [territoryPath(node, slot)] };
}

/** The reset a contract write reports when it sends the revision of `change` from ready back to draft. */
export function revisionReadinessReset(change: string): ReadinessReset {
  return { slot: "next", change, from: "ready", to: "draft", note: READINESS_NOTE };
}

/** A contract write to a ready revision sends it back to draft; returns the reset and files. */
export function revisionReadinessResult(node: MindPlanNode, change: string): { reset: ReadinessReset | null; files: string[] } {
  if (revisionFor(node, change)?.state !== "ready") return { reset: null, files: [] };
  const written = writeRevisionState(node, change, "draft");
  return { reset: revisionReadinessReset(change), files: written.changed_files };
}

export function readinessFields(reset: ReadinessReset | null): Record<string, unknown> {
  return reset ? { readiness_reset: reset } : {};
}

/** The Blocked for `change` / `change_ref` on a shipped node with no open revision. */
export function shippedChangeBlocked(node: Pick<MindPlanNode, "id">): Error {
  return new Error(
    `Blocked: "${node.id}" is shipped with no open revision of that change. Record a confirmation if its behavior did not change, or open_next if it did.`
  );
}

/**
 * The Blocked a text or claim write to a revision that linking opened gets (SPEC §4.5): such a
 * revision takes edges only until open_next gives it a why.
 */
export function assertRevisionTakesText(node: MindPlanNode, change: string, tool: string): void {
  const rev = revisionFor(node, change);
  if (!rev || rev.why) return;
  throw new Error(
    `Blocked: Reopen: revision "${change}" of "${node.id}" was opened by linking and takes edges only. ${tool} changes its text or claims, ` +
      `which reopens "${node.id}": call open_next({ node_id: "${node.id}", change: "${change}" }), read the refusal, then retry with force and why.`
  );
}
