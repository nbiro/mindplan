/**
 * The Compiler Rules — strict validation for MindPlan state mutations.
 * Every violation throws an Error whose message starts with "Blocked: ".
 */

import type {
  BugState,
  EdgeType,
  ExecutionState,
  FoundationRole,
  CapabilityState,
  MindPlanGraph,
  MindPlanNode,
  NextPipelineState,
  NodeState,
  ProductionState,
} from "../f-domain-model/types.js";
import {
  BUG_STATES,
  BUG_TRANSITIONS,
  EXECUTION_STATES,
  EXECUTION_TRANSITIONS,
  isBugState,
  isExecutionState,
  isNextPipelineState,
  isOpenBugState,
  isPipelineNodeType,
  isProductionState,
  PRE_SHIP_STATES,
  PRODUCTION_TRANSITIONS,
  SHIP_TRANSITION,
} from "../f-domain-model/types.js";
import {
  claimEntryExists,
  expandClaims,
} from "../f-source-index/claims.js";
import { countCheckboxesInText } from "../f-territory-store/store.js";
import {
  graphUnder,
  openChanges,
  resolveRevisionChange,
  revisionFor,
  withRevision,
} from "../f-revision-model/index.js";
import { assertMinimumTerritoryShape, slotSource } from "./shape.js";


export function blocked(message: string): Error {
  return new Error(`Blocked: ${message}`);
}

export { assertMinimumTerritoryShape } from "./shape.js";

function runMinimumTerritoryShape(
  node: MindPlanNode,
  newStatus: string,
  slot: "current" | "next" = "current"
): void {
  if (newStatus === "ready" || newStatus === SHIP_TRANSITION || newStatus === "resolved") {
    assertMinimumTerritoryShape(node, slot);
  }
}

/** True when the node's `next` is the view of one of its open revisions. */
function nextIsRevisionView(n: MindPlanNode): boolean {
  return Boolean(n.next?.change && revisionFor(n, n.next.change));
}

/**
 * The graph with every `next` view the loader filled from a single open revision removed: live
 * only, so no change's revision is visible.
 */
export function liveGraph(graph: MindPlanGraph): MindPlanGraph {
  if (!graph.nodes.some(nextIsRevisionView)) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (!nextIsRevisionView(n)) return n;
      const copy = { ...n };
      delete copy.next;
      return copy;
    }),
  };
}

/**
 * The graph the check and the gates judge (SPEC §8.1): plans are invisible. A Foundation,
 * Interaction, or Interface that has not shipped and is `draft` or `ready` keeps its node and edges
 * but loses its claims, attributed files, and linked tests (they own nothing); a revision in `draft`
 * or `ready` (stale ones included) is dropped. Nodes in `keep` are left as they are: the slots a
 * call is moving, judged on what they will be. The input is never mutated.
 */
export function checkView(graph: MindPlanGraph, keep: Iterable<string> = []): MindPlanGraph {
  const kept = new Set(keep);
  const plan = (state: string) => state === "draft" || state === "ready";
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (kept.has(n.id) || !isPipelineNodeType(n.type)) return n;
      if (!n.shipped_at) {
        if (!plan(n.state)) return n;
        const copy = { ...n };
        delete copy.implements;
        delete copy.attributed;
        delete copy.tests;
        return copy;
      }
      const revisions = n.open_revisions ?? [];
      const building = revisions.filter((r) => r.state === "in-progress" && r.live_changed.length === 0);
      if (building.length === revisions.length) return n;
      const copy = { ...n };
      if (building.length > 0) copy.open_revisions = building;
      else delete copy.open_revisions;
      delete copy.next;
      if (building.length === 1) copy.next = withRevision(copy, building[0].change).next;
      return copy;
    }),
  };
}

/**
 * The graph a revision of `change` is judged against: live with only that change's revisions applied (`graphUnder` over `liveGraph`). A next view the loader filled from a
 * revision of another change is invisible here.
 */
export function revisionGraph(graph: MindPlanGraph, change: string): MindPlanGraph {
  return graphUnder(liveGraph(graph), change);
}

/**
 * The node as change `change` sees it: live plus its revision of `change` (`withRevision`), or the
 * node as is when it has none.
 */
export function nodeUnder(node: MindPlanNode, change: string): MindPlanNode {
  return revisionFor(node, change) ? withRevision(node, change) : node;
}

/** True when `n` is a member of change `change` (see `changeMembers`). */
export function isRevisionOf(n: MindPlanNode, change: string): boolean {
  if (!isPipelineNodeType(n.type)) return false;
  if (n.shipped_at) return Boolean(revisionFor(n, change));
  return n.change === change && n.state !== "cancelled" && n.state !== "deprecated";
}

/**
 * Open revisions in a change: Foundations, Interactions, and Interfaces that belong to `change` —
 * a shipped node with an open revision of it, or a pre-ship node
 * whose live `change` it is and that is not retired. Draft and ready revisions belong too. A
 * shipped member is returned as `nodeUnder(node, change)`: a view whose `next` is that change's
 * revision, so slot-reading code judges this change only. Views are copies: write through the
 * graph's own node (find it by id).
 */
export function changeMembers(graph: MindPlanGraph, change: string): MindPlanNode[] {
  return graph.nodes.filter((n) => isRevisionOf(n, change)).map((n) => nodeUnder(n, change));
}

/** Every change a node is an open revision of: its open revisions, or its pre-ship change. */
export function nodeChanges(n: MindPlanNode): string[] {
  if (!isPipelineNodeType(n.type)) return [];
  if (n.shipped_at) return [...new Set(openChanges(n))].sort();
  if (!n.change || n.state === "cancelled" || n.state === "deprecated") return [];
  return [n.change];
}

/** Every change id that has at least one open revision. */
export function changesWithRevisions(graph: MindPlanGraph): Set<string> {
  const out = new Set<string>();
  for (const n of graph.nodes) for (const c of nodeChanges(n)) out.add(c);
  return out;
}

/** Every open revision of a node as a view each (`nodeUnder`). Empty when none is open. */
export function revisionViews(n: MindPlanNode): MindPlanNode[] {
  return openChanges(n).map((c) => nodeUnder(n, c));
}

export function findNode(graph: MindPlanGraph, id: string): MindPlanNode {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node) {
    throw blocked(`node "${id}" does not exist in mindplan territory.`);
  }
  return node;
}

function edgesFrom(graph: MindPlanGraph, sourceId: string, type: EdgeType): MindPlanNode[] {
  return graph.edges
    .filter((e) => e.source === sourceId && e.type === type)
    .map((e) => findNode(graph, e.target));
}

/** Interactions linked to a Capability via belongs_to edges. */
export function interactionsOfCapability(graph: MindPlanGraph, capabilityId: string): MindPlanNode[] {
  return graph.edges
    .filter((e) => e.type === "belongs_to" && e.target === capabilityId)
    .map((e) => findNode(graph, e.source))
    .filter((n) => n.type === "Interaction");
}

function isShipped(node: MindPlanNode): boolean {
  return isPipelineNodeType(node.type) && !!node.shipped_at;
}

/** Open Bugs with an affects edge pointing at targetId. */
export function openBugsAffecting(graph: MindPlanGraph, targetId: string): MindPlanNode[] {
  return graph.edges
    .filter((e) => e.type === "affects" && e.target === targetId)
    .map((e) => findNode(graph, e.source))
    .filter((n) => n.type === "Bug" && isOpenBugState(n.state));
}

/** The edges that make their source a dependent of their target (SPEC §2.4). */
const DEPENDENT_EDGE_TYPES = new Set<string>(["depends_on", "exposes", "mounts"]);

/** Nodes with a direct depends_on, exposes, or mounts edge pointing at targetId. */
export function dependentsOf(graph: MindPlanGraph, targetId: string): MindPlanNode[] {
  const ids = new Set(graph.edges.filter((e) => DEPENDENT_EDGE_TYPES.has(e.type) && e.target === targetId).map((e) => e.source));
  return [...ids].map((id) => findNode(graph, id)).sort((a, b) => a.id.localeCompare(b.id));
}

export function computeProductionState(
  graph: MindPlanGraph,
  nodeId: string
): ProductionState {
  return openBugsAffecting(graph, nodeId).length > 0 ? "unstable" : "stable";
}

function runCompletionCheck(
  node: MindPlanNode,
  targetLabel: string,
  slot: "current" | "next" = "current"
): void {
  const source = slotSource(node, slot);
  if (source.text === null) {
    throw blocked(`${slot} file not found for node "${node.id}" (expected at ${source.relPath}).`);
  }
  const unchecked = countCheckboxesInText(source.text).unchecked;
  if (unchecked > 0) {
    throw blocked(
      `Completion Check. ${unchecked} open checklist item(s) remain in ${node.id}/${source.file}. ` +
        `Tick each before "${targetLabel}", or close it with a note or "not applicable" and a reason.`
    );
  }
}

/** Pre-ship Interaction/Interface/Foundation title/description/role edits; shipped scope changes use open_next. */
export function assertPipelineTerritoryScalarsEditable(
  node: MindPlanNode,
  field: "title" | "description" | "role",
  slot: "current" | "next" = "current"
): void {
  if (field === "role") {
    if (node.type !== "Foundation") {
      throw blocked(`role only applies to Foundations; "${node.id}" is a ${node.type}.`);
    }
  } else if (node.type !== "Interaction" && node.type !== "Interface" && node.type !== "Foundation") {
    return;
  }
  if (slot === "next") {
    if (!node.next) {
      throw blocked(
        `cannot edit ${field} on next: "${node.id}" has no open revision. Open one with open_next({ node_id: "${node.id}", change }).`
      );
    }
    return;
  }
  if (isProductionState(node.state) || node.state === "deprecated" || node.state === "cancelled") {
    throw blocked(
      `${field} cannot be changed on ${node.type} "${node.id}" (${node.state}). ` +
        (node.state === "cancelled"
          ? `Cancelled ${node.type}s are terminal.`
          : `Use open_next for a behavior change, or reason: "text" for a wording fix.`)
    );
  }
  if (!(PRE_SHIP_STATES as readonly string[]).includes(node.state)) {
    throw blocked(
      `${field} cannot be changed on ${node.type} "${node.id}" in state "${node.state}". ` +
        `Allowed pre-ship states: ${PRE_SHIP_STATES.join(", ")}.`
    );
  }
}


/**
 * Active-slot implements must be non-empty and every entry must exist on disk
 * when entering in-review or ship.
 */
export function assertImplementsForReviewOrShip(
  node: MindPlanNode,
  slot: "current" | "next" = "current",
  root?: string
): void {
  if (!isPipelineNodeType(node.type)) return;
  const entries =
    slot === "next" && node.next ? node.next.implements ?? [] : node.implements ?? [];
  if (entries.length === 0) {
    throw blocked(
      `Implements required. "${node.id}" ${slot === "next" ? "next " : ""}must declare a non-empty ` +
        `implements list via set_implementation_files before ship.`
    );
  }
  const missing: string[] = [];
  for (const entry of entries) {
    if (!claimEntryExists(entry, root)) missing.push(entry);
  }
  if (missing.length > 0) {
    throw blocked(
      `Implements presence. "${node.id}" ${slot === "next" ? "next " : ""}implements entries ` +
        `missing on disk: ${missing.map((m) => `"${m}"`).join(", ")}.`
    );
  }
}

function runImplementsGate(
  node: MindPlanNode,
  newStatus: string,
  slot: "current" | "next" = "current"
): void {
  if (newStatus === SHIP_TRANSITION) assertImplementsForReviewOrShip(node, slot);
}

/**
 * Effective Foundation role (next.role while evolving, else live role, else description tag).
 */
export function effectiveRole(node: MindPlanNode): FoundationRole | undefined {
  if (node.type !== "Foundation") return undefined;
  if (node.next?.role) return node.next.role;
  if (node.role) return node.role;
  const desc = node.next?.description ?? node.description ?? "";
  if (/^Assembler\b/i.test(desc)) return "assembler";
  if (/^Infra\b/i.test(desc)) return "infra";
  if (/^Design system\b/i.test(desc)) return "design-system";
  if (/^Adapter\b/i.test(desc)) return "adapter";
  return undefined;
}

/**
 * Transitive depends_on Foundations. Stops at assembler (does not continue past it).
 * While next is open, live and next edges both count (union of targets).
 */
export function reachableFoundations(
  node: MindPlanNode,
  graph: MindPlanGraph
): MindPlanNode[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const result: MindPlanNode[] = [];
  const seen = new Set<string>();
  const stack: string[] = [];

  function pushDeps(n: MindPlanNode): void {
    const ids = new Set<string>(n.depends_on ?? []);
    if (n.next?.depends_on) {
      for (const id of n.next.depends_on) ids.add(id);
    }
    for (const id of ids) stack.push(id);
  }

  pushDeps(node);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const target = byId.get(id);
    if (!target || target.type !== "Foundation") continue;
    result.push(target);
    if (effectiveRole(target) === "assembler") continue;
    pushDeps(target);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Import matrix: may `fromOwner` import a file owned by `toOwner`?
 */
export function importAllowed(
  fromOwner: MindPlanNode,
  toOwner: MindPlanNode,
  graph: MindPlanGraph
): boolean {
  if (fromOwner.id === toOwner.id) return true;

  const reachableIds = new Set(reachableFoundations(fromOwner, graph).map((n) => n.id));

  if (fromOwner.type === "Interaction") {
    return toOwner.type === "Foundation" && reachableIds.has(toOwner.id);
  }

  if (fromOwner.type === "Interface") {
    if (toOwner.type === "Foundation" && reachableIds.has(toOwner.id)) return true;
    if (toOwner.type === "Interaction") {
      return effectiveExposes(fromOwner).includes(toOwner.id);
    }
    return false;
  }

  if (fromOwner.type === "Foundation") {
    if (toOwner.type === "Foundation" && reachableIds.has(toOwner.id)) return true;
    // A composition root: a Foundation may import exactly the Interfaces it mounts.
    if (toOwner.type === "Interface" && effectiveMounts(fromOwner).includes(toOwner.id)) {
      return true;
    }
    if (effectiveRole(fromOwner) === "assembler") {
      // Assembler may import Interfaces/Interactions that depends_on it (live or next).
      if (toOwner.type === "Interface" || toOwner.type === "Interaction") {
        const deps = new Set<string>(toOwner.depends_on ?? []);
        if (toOwner.next?.depends_on) {
          for (const id of toOwner.next.depends_on) deps.add(id);
        }
        return deps.has(fromOwner.id);
      }
    }
    return false;
  }

  return false;
}

/**
 * Taxonomy rules for link_nodes:
 *   Interaction --belongs_to--> Capability
 *   Interaction|Interface --depends_on--> Foundation
 *   Foundation --depends_on--> Foundation
 *   Interface --exposes--> Interaction
 *   Foundation --mounts--> Interface
 *   Interaction --leads_to--> Interaction
 *   Bug --affects--> Interaction|Interface|Foundation
 *
 * Interaction → Interaction depends_on is illegal (Interaction Independence).
 */
export function validateLink(source: MindPlanNode, target: MindPlanNode, edgeType: EdgeType): void {
  if (source.id === target.id) {
    throw blocked(`cannot link node "${source.id}" to itself.`);
  }
  if (edgeType === "affects") {
    if (source.type !== "Bug") {
      throw blocked(
        `affects edges must originate from a Bug. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}".`
      );
    }
    if (
      target.type !== "Interaction" &&
      target.type !== "Interface" &&
      target.type !== "Foundation"
    ) {
      throw blocked(
        `affects edges must target an Interaction, Interface, or Foundation. Got Bug "${source.id}" -> ${target.type} "${target.id}".`
      );
    }
    return;
  }
  if (edgeType === "mounts") {
    if (source.type !== "Foundation" || target.type !== "Interface") {
      throw blocked(
        `mounts edges must go Foundation -> Interface. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}". ` +
          `A composition root (registry, route dispatcher) is a Foundation that mounts the Interfaces it imports.`
      );
    }
    return;
  }
  if (edgeType === "belongs_to") {
    if (source.type !== "Interaction" || target.type !== "Capability") {
      throw blocked(
        `belongs_to edges must go Interaction -> Capability. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}".`
      );
    }
    return;
  }
  if (edgeType === "exposes") {
    if (source.type !== "Interface" || target.type !== "Interaction") {
      throw blocked(
        `exposes edges must go Interface -> Interaction. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}".`
      );
    }
    return;
  }
  if (edgeType === "leads_to") {
    if (source.type !== "Interaction" || target.type !== "Interaction") {
      throw blocked(
        `leads_to edges must go Interaction -> Interaction. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}".`
      );
    }
    return;
  }
  // depends_on
  if (source.type === "Interaction" && target.type === "Interaction") {
    throw blocked(
      `Interaction Independence. Interactions must not depend_on each other. ` +
        `"${source.id}" -> "${target.id}" is illegal — share application state through a Foundation instead. ` +
        `Use leads_to for Capability navigation/progression only.`
    );
  }
  if (target.type !== "Foundation") {
    throw blocked(
      `depends_on edges must target a Foundation. Got ${source.type} "${source.id}" -> ${target.type} "${target.id}".`
    );
  }
  if (
    source.type !== "Interaction" &&
    source.type !== "Interface" &&
    source.type !== "Foundation"
  ) {
    throw blocked(
      `depends_on edges must originate from an Interaction, Interface, or Foundation. Got ${source.type} "${source.id}" -> Foundation "${target.id}".`
    );
  }
}

/**
 * Outgoing depends_on for cycle/closure checks: proposed next.depends_on while
 * evolving a shipped pipeline node, otherwise live depends_on.
 */
export function effectiveDependsOn(node: MindPlanNode): string[] {
  if (node.next && isPipelineNodeType(node.type)) {
    return node.next.depends_on ?? [];
  }
  return node.depends_on ?? [];
}

/**
 * Outgoing belongs_to: proposed next.belongs_to while evolving a shipped Interaction,
 * otherwise live belongs_to.
 */
export function effectiveBelongsTo(node: MindPlanNode): string[] {
  if (node.next && node.type === "Interaction") {
    return node.next.belongs_to ?? [];
  }
  return node.belongs_to ?? [];
}

/** Outgoing exposes: proposed next.exposes while evolving a shipped Interface. */
export function effectiveExposes(node: MindPlanNode): string[] {
  if (node.next && node.type === "Interface") {
    return node.next.exposes ?? [];
  }
  return node.exposes ?? [];
}

/** Outgoing mounts: proposed next.mounts while evolving a shipped Foundation. */
export function effectiveMounts(node: MindPlanNode): string[] {
  if (node.next && node.type === "Foundation") {
    return node.next.mounts ?? [];
  }
  return node.mounts ?? [];
}

/** Outgoing leads_to: proposed next.leads_to while evolving a shipped Interaction. */
export function effectiveLeadsTo(node: MindPlanNode): string[] {
  if (node.next && node.type === "Interaction") {
    return node.next.leads_to ?? [];
  }
  return node.leads_to ?? [];
}

/** Outgoing depends_on targets for a node id, optionally including a proposed edge. */
function dependsOnTargets(
  graph: MindPlanGraph,
  nodeId: string,
  proposed?: { source: string; target: string }
): string[] {
  const node = graph.nodes.find((n) => n.id === nodeId);
  const targets = node ? [...effectiveDependsOn(node)] : [];
  if (
    proposed &&
    proposed.source === nodeId &&
    !targets.includes(proposed.target)
  ) {
    targets.push(proposed.target);
  }
  return targets;
}

/** Returns true if targetId is reachable from startId via effective depends_on edges. */
function hasDependsOnPath(
  graph: MindPlanGraph,
  startId: string,
  targetId: string,
  proposed?: { source: string; target: string }
): boolean {
  const visited = new Set<string>();
  const stack = [startId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === targetId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const t of dependsOnTargets(graph, current, proposed)) {
      stack.push(t);
    }
  }
  return false;
}

/** Rejects depends_on edges that would create a cycle in the effective dependency graph. */
export function assertAcyclicDependsOn(
  graph: MindPlanGraph,
  sourceId: string,
  targetId: string
): void {
  if (sourceId === targetId) {
    throw blocked(
      `depends_on edge ${sourceId} -> ${targetId} would create a dependency cycle.`
    );
  }
  const proposed = { source: sourceId, target: targetId };
  if (hasDependsOnPath(graph, targetId, sourceId, proposed)) {
    throw blocked(
      `depends_on edge ${sourceId} -> ${targetId} would create a dependency cycle.`
    );
  }
}

/**
 * Rejects a cyclic effective depends_on DAG (live + next.depends_on).
 * Used as a ship-promote safety net after link-time checks.
 */
export function assertEffectiveDependsOnAcyclic(graph: MindPlanGraph): void {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const n of graph.nodes) color.set(n.id, WHITE);

  function visit(id: string): string | null {
    color.set(id, GRAY);
    for (const t of dependsOnTargets(graph, id)) {
      const c = color.get(t) ?? WHITE;
      if (c === GRAY) return id;
      if (c === WHITE) {
        const hit = visit(t);
        if (hit) return hit;
      }
    }
    color.set(id, BLACK);
    return null;
  }

  for (const n of graph.nodes) {
    if ((color.get(n.id) ?? WHITE) !== WHITE) continue;
    const hit = visit(n.id);
    if (hit) {
      throw blocked(
        `depends_on graph contains a cycle involving proposed next edges (detected near "${hit}").`
      );
    }
  }
}

/**
 * `open_next` on `node` under `change`: the node is a shipped Foundation, Interaction, or Interface
 * and has no open revision of `change`, or only one that linking opened (no `why`, SPEC §4.5).
 */
export function validateOpenNext(node: MindPlanNode, change: string): void {
  if (!isPipelineNodeType(node.type)) {
    throw blocked(`only Foundations, Interactions, and Interfaces open revisions. Got ${node.type} "${node.id}".`);
  }
  if (node.state !== "stable" && node.state !== "unstable") {
    throw blocked(
      `only shipped Foundations, Interactions, and Interfaces open revisions. "${node.id}" is "${node.state}": edit it directly.`
    );
  }
  const open = revisionFor(node, change);
  if (open?.why) {
    throw blocked(
      `"${node.id}" already has an open revision of change "${change}" (${open.state}). Edit it with change: "${change}".`
    );
  }
}

export type DependentEntry = { node: MindPlanNode; distance: number };

/** Transitive dependents (reverse depends_on, exposes, mounts; BFS, not past a mounting node) from a single seed. */
export function transitiveDependents(
  graph: MindPlanGraph,
  nodeId: string
): DependentEntry[] {
  return reverseDependsOnClosure(graph, [nodeId]);
}

/** Blast-radius dependents: reverse BFS over dependent edges from `nodeId`. */
export function blastRadiusDependents(
  graph: MindPlanGraph,
  nodeId: string
): { affected: DependentEntry[] } {
  return {
    affected: reverseDependsOnClosure(graph, [nodeId]),
  };
}

/**
 * Reverse BFS over dependent edges from one or more distance-0 seeds (seeds omitted from results).
 * A node reached through `mounts` is a dependent, but the walk does not go on from it (SPEC §2.4):
 * what depends on a mounting Foundation relies on that Foundation, not on the Interfaces it mounts.
 * The same node reached through `depends_on` or `exposes` is walked on from as usual.
 */
function reverseDependsOnClosure(
  graph: MindPlanGraph,
  seeds: string[]
): DependentEntry[] {
  const result: DependentEntry[] = [];
  const seen = new Set<string>(seeds);
  const walked = new Set<string>(seeds);
  const queue: { id: string; distance: number }[] = seeds.map((id) => ({
    id,
    distance: 0,
  }));

  while (queue.length > 0) {
    const { id: current, distance } = queue.shift()!;
    for (const edge of graph.edges) {
      if (edge.target !== current || !DEPENDENT_EDGE_TYPES.has(edge.type)) continue;
      const sourceId = edge.source;
      const d = distance + 1;
      if (!seen.has(sourceId)) {
        seen.add(sourceId);
        result.push({ node: findNode(graph, sourceId), distance: d });
      }
      if (edge.type !== "mounts" && !walked.has(sourceId)) {
        walked.add(sourceId);
        queue.push({ id: sourceId, distance: d });
      }
    }
  }

  return result.sort(
    (a, b) => a.distance - b.distance || a.node.id.localeCompare(b.node.id)
  );
}

export type ReachabilityEntry = { node: MindPlanNode; distance: number };

/** Downstream Interactions reachable via leads_to (BFS). Cycles allowed; each node once. */
export function leadsToDownstream(
  graph: MindPlanGraph,
  interactionId: string
): ReachabilityEntry[] {
  const result: ReachabilityEntry[] = [];
  const seen = new Set<string>([interactionId]);
  const queue: { id: string; distance: number }[] = [{ id: interactionId, distance: 0 }];

  while (queue.length > 0) {
    const { id: current, distance } = queue.shift()!;
    const currentNode = graph.nodes.find((n) => n.id === current);
    const targets = currentNode ? effectiveLeadsTo(currentNode) : [];
    // Also walk live edges in case frontmatter arrays and edges diverge
    for (const edge of graph.edges) {
      if (edge.source === current && edge.type === "leads_to" && !targets.includes(edge.target)) {
        targets.push(edge.target);
      }
    }
    for (const targetId of targets) {
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      const node = findNode(graph, targetId);
      if (node.type !== "Interaction") continue;
      const d = distance + 1;
      result.push({ node, distance: d });
      queue.push({ id: targetId, distance: d });
    }
  }

  return result.sort(
    (a, b) => a.distance - b.distance || a.node.id.localeCompare(b.node.id)
  );
}

/** Interfaces that expose the given Interaction (via exposes edges / effectiveExposes). */
export function interfacesExposing(
  graph: MindPlanGraph,
  interactionId: string
): MindPlanNode[] {
  const result: MindPlanNode[] = [];
  const seen = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.type !== "exposes" || edge.target !== interactionId) continue;
    if (seen.has(edge.source)) continue;
    seen.add(edge.source);
    const node = findNode(graph, edge.source);
    if (node.type === "Interface") result.push(node);
  }
  for (const node of graph.nodes) {
    if (node.type !== "Interface") continue;
    if (effectiveExposes(node).includes(interactionId) && !seen.has(node.id)) {
      seen.add(node.id);
      result.push(node);
    }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

/** Capabilities that contain the given Interaction via belongs_to. */
export function capabilitiesContaining(
  graph: MindPlanGraph,
  interactionId: string
): MindPlanNode[] {
  const interaction = findNode(graph, interactionId);
  const capabilityIds = effectiveBelongsTo(interaction);
  const fromEdges = graph.edges
    .filter((e) => e.type === "belongs_to" && e.source === interactionId)
    .map((e) => e.target);
  const all = new Set([...capabilityIds, ...fromEdges]);
  return [...all]
    .map((id) => findNode(graph, id))
    .filter((n) => n.type === "Capability")
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Reachability impact analysis for an Interaction focus. */
export function interactionReachability(
  graph: MindPlanGraph,
  interactionId: string
): {
  exposing_interfaces: MindPlanNode[];
  containing_capabilities: MindPlanNode[];
  leads_to_downstream: ReachabilityEntry[];
} {
  return {
    exposing_interfaces: interfacesExposing(graph, interactionId),
    containing_capabilities: capabilitiesContaining(graph, interactionId),
    leads_to_downstream: leadsToDownstream(graph, interactionId),
  };
}

export type StatusChangeResult = {
  state: NodeState;
  /** When true, caller must set shipped_at before persisting (first ship or promote next). */
  ship: boolean;
  /** When true, ship promotes `<id>.next.mdx` over `<id>.mdx`. */
  promote_next: boolean;
};

/**
 * Ship gate (SPEC §5.2 Rule 5), the parts this module owns: the slot is `in-progress` and not
 * stale, its checklist is complete, its text passes the shape gates, its claims exist, and
 * `depends_on` stays acyclic. No dependency's state is read (SPEC §4.3). The check gate (imports,
 * exclusivity, test presence) and the decision gate run in the caller.
 */
function validateShipTransition(graph: MindPlanGraph, node: MindPlanNode): ProductionState {
  if (!isPipelineNodeType(node.type)) {
    throw blocked(`only Foundations, Interactions, and Interfaces can ship to production.`);
  }
  if (node.next) {
    if (node.next.live_changed?.length) {
      throw blocked(
        `revision "${node.next.change}" of "${node.id}" is stale: live changed under it (${node.next.live_changed.join(", ")}). ` +
          `Re-read live, update the revision, and move it to ready, then in-progress, before it ships.`
      );
    }
    if (node.next.state !== "in-progress") {
      throw blocked(`ship is only allowed from in-progress. The revision of "${node.id}" is "${node.next.state}".`);
    }
    runCompletionCheck(node, SHIP_TRANSITION, "next");
    runMinimumTerritoryShape(node, SHIP_TRANSITION, "next");
    runImplementsGate(node, SHIP_TRANSITION, "next");
    assertEffectiveDependsOnAcyclic(graph);
    return computeProductionState(graph, node.id);
  }
  if (node.state !== "in-progress") {
    throw blocked(`ship is only allowed from in-progress. "${node.id}" is "${node.state}".`);
  }
  runCompletionCheck(node, SHIP_TRANSITION, "current");
  runMinimumTerritoryShape(node, SHIP_TRANSITION, "current");
  runImplementsGate(node, SHIP_TRANSITION, "current");
  return computeProductionState(graph, node.id);
}

function validateBugRules(graph: MindPlanGraph, bug: MindPlanNode, newStatus: BugState): void {
  const targets = edgesFrom(graph, bug.id, "affects");
  if ((newStatus === "triaged" || newStatus === "fixing") && targets.length === 0) {
    throw blocked(
      `Ghost Bug. "${bug.id}" has no affects edge to an Interaction, Interface, or Foundation. Link it with link_nodes before moving it to "${newStatus}".`
    );
  }
  if (newStatus === "resolved") {
    runCompletionCheck(bug, newStatus, "current");
    runMinimumTerritoryShape(bug, newStatus, "current");
  }
}

function validateInteractionRulesForEdges(
  interaction: MindPlanNode,
  newStatus: ExecutionState | NextPipelineState,
  belongsTo: string[],
  dependsOn: string[],
  graph: MindPlanGraph
): void {
  if (newStatus === "ready" || newStatus === "in-progress") {
    if (belongsTo.length === 0) {
      throw blocked(
        `Ghost Interaction. "${interaction.id}" has no belongs_to edge to a Capability. Link it with link_nodes before moving it to "${newStatus}".`
      );
    }
    const foundations = dependsOn
      .map((id) => findNode(graph, id))
      .filter((n) => n.type === "Foundation");
    if (foundations.length === 0) {
      throw blocked(
        `Ghost Interaction. "${interaction.id}" has no depends_on edge to a Foundation. Link it with link_nodes before moving it to "${newStatus}".`
      );
    }
  }
}

function validateInterfaceRulesForEdges(
  iface: MindPlanNode,
  newStatus: ExecutionState | NextPipelineState,
  exposes: string[],
  graph: MindPlanGraph
): void {
  if (newStatus === "ready" || newStatus === "in-progress") {
    if (exposes.length === 0) {
      throw blocked(
        `Ghost Interface. "${iface.id}" has no exposes edge to an Interaction. Link it with link_nodes before moving it to "${newStatus}".`
      );
    }
    for (const id of exposes) {
      const target = findNode(graph, id);
      if (target.type !== "Interaction") {
        throw blocked(
          `Ghost Interface. "${iface.id}" exposes target "${id}" is a ${target.type}, not an Interaction.`
        );
      }
    }
  }
}

function validateInteractionRules(
  graph: MindPlanGraph,
  interaction: MindPlanNode,
  newStatus: ExecutionState
): void {
  const capabilities = graph.edges
    .filter((e) => e.source === interaction.id && e.type === "belongs_to")
    .map((e) => e.target);

  const dependsOn = graph.edges
    .filter((e) => e.source === interaction.id && e.type === "depends_on")
    .map((e) => e.target);

  validateInteractionRulesForEdges(interaction, newStatus, capabilities, dependsOn, graph);
  runMinimumTerritoryShape(interaction, newStatus, "current");
  runImplementsGate(interaction, newStatus, "current");
}

function validateInterfaceRules(
  graph: MindPlanGraph,
  iface: MindPlanNode,
  newStatus: ExecutionState
): void {
  const exposes = graph.edges
    .filter((e) => e.source === iface.id && e.type === "exposes")
    .map((e) => e.target);

  validateInterfaceRulesForEdges(iface, newStatus, exposes, graph);
  runMinimumTerritoryShape(iface, newStatus, "current");
  runImplementsGate(iface, newStatus, "current");
}

/** Terminal states that do not block cancelling a dependency target. */
const RETIRED_OR_CLOSED = new Set([
  "cancelled",
  "deprecated",
  "resolved",
  "wontfix",
]);








/**
 * Cancel (SPEC §4.1, §5.2 Rule 10): a node that never shipped, with no open revision, that no
 * active node still depends on: no active node `depends_on` it (live or in an open revision), no
 * active Foundation `mounts` it, and no shipped Interface `exposes` it.
 */
function validateCancelTransition(graph: MindPlanGraph, node: MindPlanNode): void {
  if (!isPipelineNodeType(node.type)) {
    throw blocked(`cancelled only applies to Foundations, Interactions, and Interfaces. Got ${node.type} "${node.id}".`);
  }
  const byId = new Map<string, string>();
  // depends_on blocks in any active state; mounts and shipped exposes are judged below.
  for (const e of graph.edges) {
    if (e.type !== "depends_on" || e.target !== node.id) continue;
    const dep = findNode(graph, e.source);
    if (!RETIRED_OR_CLOSED.has(dep.state)) byId.set(dep.id, `"${dep.id}" (depends_on, ${dep.state})`);
  }
  for (const other of graph.nodes) {
    if (other.id === node.id || RETIRED_OR_CLOSED.has(other.state)) continue;
    for (const view of revisionViews(other)) {
      if (view.next?.depends_on?.includes(node.id)) byId.set(other.id, `"${other.id}" (revision "${view.next.change}" depends_on)`);
    }
    if (node.type === "Interface" && (other.mounts ?? []).includes(node.id)) byId.set(other.id, `"${other.id}" (mounts)`);
    if (node.type === "Interaction" && isProductionState(other.state) && (other.exposes ?? []).includes(node.id)) {
      byId.set(other.id, `"${other.id}" (exposes, ${other.state})`);
    }
  }
  if (byId.size > 0) {
    const list = [...byId.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v).join(", ");
    throw blocked(
      `Cancel: "${node.id}" still has dependents: ${list}. Ship it instead, or remove those edges first (link_nodes with remove: true).`
    );
  }
}

function resolveNextStatusChange(
  graph: MindPlanGraph,
  node: MindPlanNode,
  newStatus: string
): StatusChangeResult {
  const next = node.next!;
  if (newStatus === "deprecated" || newStatus === "cancelled") {
    throw blocked(
      `"${newStatus}" acts on the live node; "${node.id}" has an open revision here. Pass the node without change to retire it, or discard the revision.`
    );
  }
  if (newStatus === SHIP_TRANSITION) {
    const productionState = validateShipTransition(graph, node);
    return { state: productionState, ship: true, promote_next: true };
  }
  if (!isNextPipelineState(newStatus)) {
    throw blocked(`"${newStatus}" is not a valid revision state. Valid: draft, ready, in-progress, or ship from in-progress.`);
  }
  // A stale revision reads as draft (SPEC §4.5): it goes through ready again before it starts.
  const current: NextPipelineState = next.live_changed?.length ? "draft" : next.state;
  if (newStatus === current) throw blocked(`the revision of "${node.id}" is already in state "${current}".`);
  if (!EXECUTION_TRANSITIONS[current]?.includes(newStatus)) {
    throw blocked(
      `illegal revision transition "${current}" -> "${newStatus}" for node "${node.id}". ` +
        `Allowed from "${current}": ${EXECUTION_TRANSITIONS[current]?.join(", ") || "(none)"}.` +
        (next.live_changed?.length ? ` The revision is stale (live changed: ${next.live_changed.join(", ")}); re-read live and move it to ready.` : "")
    );
  }
  if (node.type === "Interaction") {
    validateInteractionRulesForEdges(node, newStatus, next.belongs_to ?? [], next.depends_on ?? [], graph);
  } else if (node.type === "Interface") {
    validateInterfaceRulesForEdges(node, newStatus, next.exposes ?? [], graph);
  }
  runMinimumTerritoryShape(node, newStatus, "next");
  return { state: newStatus, ship: false, promote_next: false };
}


/**
 * Resolves and validates a status mutation of one open revision: the node's revision of `change`,
 * judged against `revisionGraph(graph, change)` (live plus that change only). Blocked when the node
 * has no revision of `change`, and at in-review / ship while the revision has rebase conflicts.
 */
export function resolveRevisionStatusChange(
  graph: MindPlanGraph,
  node: MindPlanNode,
  change: string,
  newStatus: string
): StatusChangeResult {
  if (!revisionFor(node, change)) resolveRevisionChange(node, change);
  const under = revisionGraph(graph, change);
  return resolveNextStatusChange(under, findNode(under, node.id), newStatus);
}

/**
 * Resolves and validates a status mutation. Throws "Blocked: ..." on violation. A shipped node
 * with several open revisions and no next view needs `resolveRevisionStatusChange` (Blocked here,
 * naming them).
 */
export function resolveStatusChange(
  graph: MindPlanGraph,
  node: MindPlanNode,
  newStatus: string
): StatusChangeResult {
  if (node.type === "Capability") {
    throw blocked(
      `Capability states are computed automatically from their Interactions and cannot be set manually.`
    );
  }

  if (node.next) {
    return resolveNextStatusChange(graph, node, newStatus);
  }

  // `deprecated` retires the node with every open revision (the handler deletes each folder, as
  // with one); the transition below judges it on live, so it needs no revision picked.
  if ((node.open_revisions?.length ?? 0) > 1 && newStatus !== "deprecated") {
    if (newStatus === "cancelled") {
      throw blocked(
        `cannot set "${newStatus}" on "${node.id}" while open revisions exist (${openChanges(node).map((c) => `"${c}"`).join(", ")}). Discard or ship each first.`
      );
    }
    resolveRevisionChange(node);
  }

  if (isProductionState(node.state)) {
    if (newStatus === "deprecated") {
      return { state: "deprecated", ship: false, promote_next: false };
    }
    const allowed = PRODUCTION_TRANSITIONS[node.state];
    throw blocked(
      `illegal transition "${node.state}" -> "${newStatus}" for node "${node.id}". ` +
        `Allowed from "${node.state}": ${allowed.join(", ") || "(none)"}. ` +
        `Production posture (stable/unstable) is computed automatically from open Bugs. ` +
        `Use open_next to change a shipped node's behavior. ` +
        `A mistaken ship is undone by a person with the CLI: mindplan-mcp force-unship ${node.id} --confirm unship:${node.id}.`
    );
  }

  if (node.type === "Bug") {
    if (!isBugState(newStatus)) {
      throw blocked(
        `"${newStatus}" is not a valid Bug state. Valid states: ${BUG_STATES.join(" -> ")}.`
      );
    }
    const current = node.state as BugState;
    if (newStatus === current) {
      throw blocked(`node "${node.id}" is already in state "${current}".`);
    }
    if (!BUG_TRANSITIONS[current]?.includes(newStatus)) {
      throw blocked(
        `illegal transition "${current}" -> "${newStatus}" for node "${node.id}". ` +
          `Allowed from "${current}": ${BUG_TRANSITIONS[current]?.join(", ") || "(none)"}.`
      );
    }
    validateBugRules(graph, node, newStatus);
    return { state: newStatus, ship: false, promote_next: false };
  }

  // Foundation / Interaction / Interface (first build, no next)
  if (newStatus === SHIP_TRANSITION) {
    const productionState = validateShipTransition(graph, node);
    return { state: productionState, ship: true, promote_next: false };
  }

  if (!isExecutionState(newStatus)) {
    throw blocked(
      `"${newStatus}" is not a valid state. Valid manual states: ${EXECUTION_STATES.join(", ")}, or "${SHIP_TRANSITION}" from in-progress. ` +
        `Production states stable/unstable are computed automatically after shipping.`
    );
  }

  const current = node.state as ExecutionState;
  if (newStatus === current) {
    throw blocked(`node "${node.id}" is already in state "${current}".`);
  }
  if (isShipped(node)) {
    throw blocked(
      `node "${node.id}" has already shipped (shipped_at: ${node.shipped_at}). Use deprecated to retire it; stable/unstable are computed from Bugs. Use open_next to evolve.`
    );
  }
  if (!EXECUTION_TRANSITIONS[current]?.includes(newStatus)) {
    throw blocked(
      `illegal transition "${current}" -> "${newStatus}" for node "${node.id}". ` +
        `Allowed from "${current}": ${EXECUTION_TRANSITIONS[current]?.join(", ") || "(none)"}.`
    );
  }

  if (newStatus === "cancelled") {
    validateCancelTransition(graph, node);
  }

  if (node.type === "Interaction") {
    validateInteractionRules(graph, node, newStatus);
  } else if (node.type === "Interface") {
    validateInterfaceRules(graph, node, newStatus);
  } else if (node.type === "Foundation") {
    runMinimumTerritoryShape(node, newStatus, "current");
    runImplementsGate(node, newStatus, "current");
  }

  return { state: newStatus, ship: false, promote_next: false };
}

/** Exact confirm token required by force_unship (Rule 10). */
export function forceUnshipConfirmToken(nodeId: string): string {
  return `unship:${nodeId}`;
}

/**
 * Rule 10 — Force Unship (mistaken ship recovery).
 * Validates and returns the pre-ship target state. Caller clears shipped_at and persists.
 */
export function resolveForceUnship(
  graph: MindPlanGraph,
  node: MindPlanNode,
  newStatus: string,
  confirm: string
): NextPipelineState {
  if (confirm !== forceUnshipConfirmToken(node.id)) {
    throw blocked(
      `force-unship requires --confirm ${forceUnshipConfirmToken(node.id)}, given by a person.`
    );
  }

  if (!isPipelineNodeType(node.type)) {
    throw blocked(
      `force_unship only applies to Foundations, Interactions, and Interfaces. Got ${node.type} "${node.id}".`
    );
  }

  if (!isProductionState(node.state)) {
    throw blocked(
      `force_unship only applies to stable/unstable nodes. "${node.id}" is currently "${node.state}".`
    );
  }

  if (node.next) {
    throw blocked(
      `cannot force-unship "${node.id}" while an open revision exists (state "${node.next.state}"). Discard it first.`
    );
  }
  if (node.open_revisions?.length) {
    throw blocked(
      `cannot force-unship "${node.id}" while open revisions exist (${openChanges(node).map((c) => `"${c}"`).join(", ")}). Discard each first.`
    );
  }

  const shippedDependents = dependentsOf(graph, node.id).filter((n) =>
    isProductionState(n.state)
  );
  if (shippedDependents.length > 0) {
    const list = shippedDependents.map((n) => `"${n.id}" (${n.state})`).join(", ");
    throw blocked(
      `cannot force_unship "${node.id}" while shipped dependents exist: ${list}. ` +
        `Force-unship or deprecate those first.`
    );
  }

  if (!isNextPipelineState(newStatus)) {
    throw blocked(
      `"${newStatus}" is not a valid force-unship target. Valid: draft, ready, in-progress.`
    );
  }

  if (node.type === "Interaction") {
    validateInteractionRules(graph, node, newStatus);
  } else if (node.type === "Interface") {
    validateInterfaceRules(graph, node, newStatus);
  }

  return newStatus;
}

/**
 * Computed Capability state (SPEC §4.4) from its member Interactions. A member is still building
 * when it is in progress before first ship, has a revision in progress, rests on an unshipped
 * active Foundation (itself or through a shipped Interface that exposes it), or has not shipped
 * while a shipped Interface exposes it. Plans and retired members count toward neither.
 */
export function computeCapabilityState(graph: MindPlanGraph, capabilityId: string): CapabilityState {
  const interactions = interactionsOfCapability(graph, capabilityId).filter((w) => !RETIRED_OR_CLOSED.has(w.state));
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const unshippedFoundationBelow = (start: MindPlanNode): boolean => {
    const seen = new Set<string>();
    const stack = [...(start.depends_on ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const n = byId.get(id);
      if (!n || RETIRED_OR_CLOSED.has(n.state)) continue;
      if (n.type === "Foundation" && !n.shipped_at) return true;
      stack.push(...(n.depends_on ?? []));
    }
    return false;
  };
  const shippedExposers = (w: MindPlanNode): MindPlanNode[] =>
    graph.nodes.filter((n) => n.type === "Interface" && n.shipped_at && !RETIRED_OR_CLOSED.has(n.state) && (n.exposes ?? []).includes(w.id));
  const shipped = interactions.filter((w) => w.shipped_at && isProductionState(w.state)).length;
  const building = interactions.filter((w) => {
    if (!w.shipped_at) return w.state === "in-progress" || shippedExposers(w).length > 0;
    if ((w.open_revisions ?? []).some((r) => r.state === "in-progress")) return true;
    if (unshippedFoundationBelow(w)) return true;
    return shippedExposers(w).some(unshippedFoundationBelow);
  }).length;
  if (shipped > 0 && building > 0) return "evolving";
  if (shipped > 0) return "stable";
  if (building > 0) return "incubation";
  return "draft";
}

export function recomputeCapabilityStates(graph: MindPlanGraph): MindPlanNode[] {
  const changed: MindPlanNode[] = [];
  const now = new Date().toISOString();
  for (const node of graph.nodes) {
    if (node.type !== "Capability") continue;
    const next: NodeState = computeCapabilityState(graph, node.id);
    if (node.state !== next) {
      node.state = next;
      node.updated_at = now;
      changed.push(node);
    }
  }
  return changed;
}

/** Recomputes stable/unstable for every shipped Foundation, Interaction, and Interface. */
export function recomputeStability(graph: MindPlanGraph): MindPlanNode[] {
  const changed: MindPlanNode[] = [];
  const now = new Date().toISOString();
  for (const node of graph.nodes) {
    if (!isPipelineNodeType(node.type)) continue;
    if (!node.shipped_at) continue;
    if (node.state === "deprecated" || node.state === "cancelled") continue;
    const next = computeProductionState(graph, node.id);
    if (node.state !== next) {
      node.state = next;
      node.updated_at = now;
      changed.push(node);
    }
  }
  return changed;
}
