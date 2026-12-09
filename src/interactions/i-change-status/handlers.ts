/**
 * Change status — owned by i-change-status: `update_node_status` (SPEC §9.4). One slot, a batch, or
 * a scoped walk along `draft → ready → in-progress → ship` (Bugs: `open → triaged → fixing →
 * resolved`), plus `discard` of one revision or a whole change. A ship writes the node's change log
 * (SPEC §3.7) and resets sibling revisions live moved under (SPEC §4.5). `forceUnship` is the CLI's.
 */

import * as fs from "fs";
import * as path from "path";
import {
  EDGE_TYPES,
  isNextPipelineState,
  isPipelineNodeType,
  type MindPlanGraph,
  type MindPlanNode,
  type ProductionState,
} from "../../foundations/f-domain-model/types.js";
import {
  clearAttributed,
  freshLiveAtomicOps,
  loadGraph,
  patchFrontmatter,
  projectRoot,
  readMarkdown,
  removeNode,
  stripLiveAtomicOps,
  writeChangeFrontmatter,
  writeMarkdown,
} from "../../foundations/f-territory-store/store.js";
import {
  discardRevision,
  shipRevision,
  syncNextView,
  withWrittenFiles,
  writeRevisionState,
  writtenFilesOf,
} from "../../foundations/f-territory-store/revisions.js";
import { writeLogEntry } from "../../foundations/f-territory-store/log.js";
import { graphUnder, openChanges, pickRevision, resolveRevisionChange, revisionFor, withRevision } from "../../foundations/f-revision-model/index.js";
import {
  blocked,
  changeMembers,
  checkView,
  findNode,
  liveGraph,
  recomputeCapabilityStates,
  recomputeStability,
  resolveForceUnship,
  resolveRevisionStatusChange,
  resolveStatusChange,
  revisionGraph,
} from "../../foundations/f-compiler-rules/rules.js";
import {
  assertCheckCleanForNode,
  assertCheckCleanForRevision,
  assertStartable,
  preShipChange,
  shippedOwnedFiles,
  type WalkClaims,
} from "../../foundations/f-compiler-rules/integrity.js";
import { pruneUnmapped, readUnmapped } from "../../foundations/f-baselines/unmapped.js";
import { assertDecisionForReview, createDecisionContext, type DecisionContext } from "../../foundations/f-compiler-rules/decisions.js";
import { shareWritingAdvice } from "../../foundations/f-compiler-rules/shape.js";
import { expandClaims } from "../../foundations/f-source-index/claims.js";
import {
  changedFiles,
  gateWrite,
  mutationTail,
  refreshPersistedMap,
  syncNodes,
  territoryPath,
} from "../../foundations/f-plan-writes/writes.js";

const STATUS_TIER: Record<string, number> = {
  Foundation: 0,
  Interaction: 1,
  Interface: 2,
  Bug: 3,
};

type StatusRevision = { node_id: string; new_status: string; change?: string };

/** Moves that retire a node: they act on live and delete every open revision. */
const RETIRE_STATES = new Set(["deprecated", "cancelled"]);

/**
 * Which open revision a transition of `node` moves: the revision of `change`, or the node's only
 * one; undefined for live (a pre-ship node, a Bug, a shipped node with none, or a retirement).
 * Blocked when several are open and no change is given (naming them), and when `change` names no
 * open revision.
 */
function revisionChangeFor(node: MindPlanNode, newStatus: string, change?: string): string | undefined {
  if (!isPipelineNodeType(node.type)) {
    if (change) throw blocked(`"${node.id}" is a ${node.type}; it has no revisions, so it takes no change.`);
    return undefined;
  }
  if (!node.shipped_at) {
    if (change && node.change !== change) {
      throw blocked(`"${node.id}" is not shipped and belongs to ${node.change ? `change "${node.change}"` : "no change"}, not "${change}".`);
    }
    return undefined;
  }
  if (RETIRE_STATES.has(newStatus) && !change) return undefined;
  return resolveRevisionChange(node, change) ?? undefined;
}

/** Which nodes a scoped status call walks. */
export const STATUS_SCOPES = ["all_open_updates", "node_and_dependents", "change"] as const;

export type StatusScope = (typeof STATUS_SCOPES)[number];

/** Forward build pipeline a scoped call walks each node through. */
const WALK_PIPELINE = ["draft", "ready", "in-progress", "ship"] as const;

type StatusArgs = {
  node_id?: string;
  new_status?: string;
  revisions?: StatusRevision[];
  scope?: StatusScope;
  /**
   * Change id walked by `scope: "change"`; for a single node, which of its open revisions the
   * transition moves (optional when it has at most one).
   */
  change?: string;
  /** With `scope: "change"`: walk only these members of the change; the others stay put. */
  nodes?: string[];
  /** Let a scoped walk move every node that passes its gates and leave the blocked ones in place. */
  skip_blocked?: boolean;
  dry_run?: boolean;
};

type StatusMode = "single" | "batch" | "scope";

function normalizeStatusArgs(args: StatusArgs): { mode: StatusMode; items: StatusRevision[] } {
  const list = args.revisions;
  const hasList = Array.isArray(list) && list.length > 0;
  const hasSingle = args.node_id !== undefined || args.new_status !== undefined;
  if (args.scope !== undefined) {
    if (hasList) {
      throw blocked("update_node_status accepts either scope or revisions, not both.");
    }
    if (!(STATUS_SCOPES as readonly string[]).includes(args.scope)) {
      throw blocked(`scope must be one of: ${STATUS_SCOPES.join(", ")}.`);
    }
    const discarding = args.new_status === "discard";
    if (!args.new_status || (!(WALK_PIPELINE as readonly string[]).includes(args.new_status) && !discarding)) {
      throw blocked(
        `scope walks nodes forward to a target: new_status must be one of ${WALK_PIPELINE.join(", ")}, or "discard" with scope "change".`
      );
    }
    if (discarding && args.scope !== "change") throw blocked('"discard" as a scope works with scope "change" only.');
    if (args.scope === "node_and_dependents" && !args.node_id) {
      throw blocked('scope "node_and_dependents" requires node_id (the node whose open dependents walk with it).');
    }
    if (args.scope === "all_open_updates" && args.node_id) {
      throw blocked('scope "all_open_updates" takes no node_id; use "node_and_dependents" for one node.');
    }
    if (args.nodes !== undefined && args.scope !== "change") {
      throw blocked('nodes is only used with scope "change" (the members of the change to walk).');
    }
    if (args.nodes !== undefined && (!Array.isArray(args.nodes) || args.nodes.length === 0)) {
      throw blocked('nodes lists the members of the change to walk; pass at least one, or omit it to walk the whole change.');
    }
    if (args.scope === "change") {
      if (!args.change) {
        throw blocked('scope "change" requires change (the change id whose revisions walk together).');
      }
      if (args.node_id) {
        throw blocked('scope "change" takes no node_id; the change names its revisions.');
      }
    } else if (args.change !== undefined) {
      throw blocked('change is only used with scope "change".');
    }
    return { mode: "scope", items: [] };
  }
  if (args.nodes !== undefined) {
    throw blocked('nodes is only used with scope "change" (the members of the change to walk).');
  }
  if (args.change !== undefined && hasList) {
    throw blocked('change picks the revision of a single node (node_id + new_status) or the change of scope "change"; not a revisions list.');
  }
  if (args.skip_blocked === true) {
    throw blocked("skip_blocked only applies to a scoped walk (scope + new_status).");
  }
  if (hasList && hasSingle) {
    throw blocked(
      "update_node_status accepts either node_id + new_status, or revisions, not both."
    );
  }
  if (hasList) {
    for (const item of list!) {
      if (!item?.node_id || !item?.new_status) {
        throw blocked("each revision needs node_id and new_status.");
      }
    }
    return { mode: "batch", items: list! };
  }
  if (!args.node_id || args.new_status === undefined || args.new_status === "") {
    throw blocked(
      "update_node_status requires node_id and new_status, a non-empty revisions list, or a scope with new_status."
    );
  }
  return {
    mode: "single",
    items: [{ node_id: args.node_id, new_status: args.new_status, ...(args.change ? { change: args.change } : {}) }],
  };
}

function orderStatusRevisions(items: StatusRevision[]): StatusRevision[] {
  const graph = loadGraph();
  const ids = new Set<string>();
  return items
    .map((item, index) => {
      const node = findNode(graph, item.node_id);
      if (node.type === "Capability") {
        throw blocked(
          "Capability states are computed automatically from their Interactions and cannot be set manually."
        );
      }
      // A node may move several of its open revisions, once per change. Keyed on the revision the
      // item means, so an omitted change and the same change named are one revision; an item
      // whose change does not resolve keeps a key of its own and Blocks on its own when tried.
      let change: string;
      try {
        change = revisionChangeFor(node, item.new_status, item.change) ?? "";
      } catch {
        // Reported by the item itself (e.g. several open revisions and no change).
        return { item, index, tier: STATUS_TIER[node.type] ?? 99 };
      }
      const key = `${item.node_id}@${change}`;
      if (ids.has(key)) {
        throw blocked(
          change
            ? `duplicate node_id "${item.node_id}" with change "${change}" in revisions.`
            : `duplicate node_id "${item.node_id}" in revisions.`
        );
      }
      ids.add(key);
      return { item, index, tier: STATUS_TIER[node.type] ?? 99 };
    })
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((row) => row.item);
}

/** State a walk moves: the revision of `change` when given, else next while evolving, else live. */
function activeState(node: MindPlanNode, change?: string): string {
  if (change) return revisionFor(node, change)?.state ?? node.state;
  return node.next ? node.next.state : node.state;
}

/**
 * A shipped node with an open revision, or a node that is being built before first ship
 * (in-progress). A draft or ready node is a plan for later work, not an update: `all_open_updates`
 * never walks it. `node_and_dependents` names its seed on purpose, so with `includePlanned`
 * the seed's dependents may be walked from draft or ready too.
 */
function isOpenUpdate(node: MindPlanNode, includePlanned = false): boolean {
  if (!isPipelineNodeType(node.type)) return false;
  if (node.next || openChanges(node).length > 0) return true;
  if (node.shipped_at) return false;
  if (node.state === "in-progress") return true;
  return includePlanned && (node.state === "draft" || node.state === "ready");
}

/** A node a scoped walk moves, and which of its open revisions (undefined: live or pre-ship). */
type ScopedNode = { node: MindPlanNode; change?: string };

/** A selected node a non-change scope leaves in place: it has several open revisions. */
type NeedsChangeWalk = { node_id: string; changes: string[] };

/**
 * Nodes a scoped call walks with the revision each row moves, in the order they must move
 * (Foundations, Interactions, Interfaces). `scope: "change"` moves each member's revision of that
 * change, one row per node. The other scopes move each node's only open revision; a node with
 * several has no single revision to move, so it is left in place and listed in `needsChangeWalk`
 * with the revisions that still have a step toward the target (walk each of those changes with
 * `scope: "change"`); one with no such revision is not listed.
 */
function selectScopedNodes(
  graph: MindPlanGraph,
  args: StatusArgs
): { rows: ScopedNode[]; needsChangeWalk: NeedsChangeWalk[] } {
  let selected: MindPlanNode[];
  if (args.scope === "all_open_updates") {
    selected = graph.nodes.filter((n) => isOpenUpdate(n));
  } else if (args.scope === "change") {
    const change = args.change!;
    const ids = new Set(changeMembers(graph, change).map((n) => n.id));
    for (const n of graph.nodes) if (revisionFor(n, change)) ids.add(n.id);
    selected = graph.nodes.filter((n) => ids.has(n.id));
    if (selected.length === 0) {
      throw blocked(
        `change "${args.change}" has no members. Set it with open_next, create_node, or patch_node_territory (change).`
      );
    }
    if (args.nodes) {
      // Only the listed members walk; an unlisted member a listed one needs is left to the gates.
      const strangers = args.nodes.filter((id) => !ids.has(id));
      if (strangers.length > 0) {
        throw blocked(
          `${strangers.map((id) => `"${id}"`).join(", ")} ${strangers.length === 1 ? "is" : "are"} not a member of change "${change}"; ` +
            `its members: ${selected.map((n) => `"${n.id}"`).join(", ")}.`
        );
      }
      const listed = new Set(args.nodes);
      selected = selected.filter((n) => listed.has(n.id));
    }
    // Ordered on the change's view: a depends_on a member's revision adds counts.
    const rows = orderForWalk(graphUnder(graph, change), selected).map((node) => ({
      node,
      ...(revisionFor(node, change) ? { change } : {}),
    }));
    return { rows, needsChangeWalk: [] };
  } else {
    const seed = findNode(graph, args.node_id!);
    const ids = new Set<string>([seed.id]);
    const queue = [seed.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of graph.edges) {
        const hit =
          (edge.type === "depends_on" && edge.target === current) ||
          (edge.type === "exposes" && edge.target === current);
        if (hit && !ids.has(edge.source)) {
          ids.add(edge.source);
          queue.push(edge.source);
        }
      }
      // Edges proposed on an open revision count too: that node ships with the new edge.
      for (const other of graph.nodes) {
        if (ids.has(other.id)) continue;
        const views = [other.next, ...openChanges(other).map((c) => withRevision(other, c).next)];
        if (views.some((v) => v && ((v.depends_on ?? []).includes(current) || (v.exposes ?? []).includes(current)))) {
          ids.add(other.id);
          queue.push(other.id);
        }
      }
    }
    selected = graph.nodes.filter((n) => ids.has(n.id) && isOpenUpdate(n, true));
  }
  const several = new Set(selected.filter((n) => openChanges(n).length > 1).map((n) => n.id));
  // Listed with the revisions that still have a step toward the target; none left, not listed.
  const needsChangeWalk = selected
    .filter((n) => several.has(n.id))
    .map((n) => ({ node_id: n.id, changes: openChanges(n).filter((c) => stepsToTarget(n, args.new_status!, c).length > 0) }))
    .filter((n) => n.changes.length > 0);
  const moving = selected
    .filter((n) => !several.has(n.id))
    .map((node) => {
      const change = revisionChangeFor(node, args.new_status!);
      return { node, ...(change ? { change } : {}) };
    });
  // Ordered on each row's revision view: a depends_on a node's open revision adds counts.
  let view = graph;
  for (const change of new Set(moving.flatMap((r) => (r.change ? [r.change] : [])))) view = graphUnder(view, change);
  const byId = new Map(moving.map((r) => [r.node.id, r]));
  const rows = orderForWalk(view, moving.map((r) => r.node)).map((node) => byId.get(node.id)!);
  return { rows, needsChangeWalk };
}

/** The reply's note when a non-change scope moves nothing and leaves nodes for change walks. */
function noNodeMovedNote(needsChangeWalk: NeedsChangeWalk[], target: string): string {
  const changes = [...new Set(needsChangeWalk.flatMap((n) => n.changes))].sort();
  return (
    `No node moved: every node still to move has several open revisions. Walk each change with ` +
    `update_node_status({ scope: "change", change, new_status: "${target}" }): ` +
    `${changes.map((c) => `"${c}"`).join(", ")}.`
  );
}

/**
 * Tier order (Foundation, Interaction, Interface), then dependency order within a tier, by the
 * depends_on edges of `graph` (a change walk passes the change's view, `graphUnder`; the other
 * scopes the view of each row's own revision). Claims do not order a walk: its ship gate judges
 * every node the walk ships by its claims after the walk (`walkClaims`).
 */
function orderForWalk(graph: MindPlanGraph, nodes: MindPlanNode[]): MindPlanNode[] {
  const inSet = new Set(nodes.map((n) => n.id));
  const done = new Set<string>();
  const out: MindPlanNode[] = [];
  const pending = [...nodes].sort(
    (a, b) =>
      (STATUS_TIER[a.type] ?? 99) - (STATUS_TIER[b.type] ?? 99) || a.id.localeCompare(b.id)
  );
  while (pending.length > 0) {
    const index = pending.findIndex((n) =>
      graph.edges.every(
        (e) =>
          !(e.source === n.id && e.type === "depends_on") ||
          !inSet.has(e.target) ||
          done.has(e.target)
      )
    );
    const [next] = pending.splice(index < 0 ? 0 : index, 1);
    done.add(next.id);
    out.push(next);
  }
  return out;
}

/** One node's walk: the revision it moves (`change`; undefined for live) and its steps. */
type WalkPlan = { node_id: string; change?: string; steps: string[] };

/**
 * The claims each node a plan ships holds once the plan is written (node id → claim entries): its
 * revision of the row's change applied, or a pre-ship node's own claims. The ship gate reads them
 * for the other nodes of the walk (`WalkClaims`), so a walk is judged by its end state: a scoped
 * walk is validated whole and writes nothing when a step Blocks.
 */
function walkClaims(graph: MindPlanGraph, plan: WalkPlan[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of plan) {
    if (!row.steps.includes("ship")) continue;
    const node = findNode(graph, row.node_id);
    out.set(row.node_id, [...((row.change ? withRevision(node, row.change).next?.implements : node.implements) ?? [])]);
  }
  return out;
}

/** Steps from a node's active state forward to the target; empty when already there or past. */
function stepsToTarget(node: MindPlanNode, target: string, change?: string): string[] {
  const from = (WALK_PIPELINE as readonly string[]).indexOf(activeState(node, change));
  const to = (WALK_PIPELINE as readonly string[]).indexOf(target);
  if (from < 0 || to < 0 || from >= to) return [];
  return WALK_PIPELINE.slice(from + 1, to + 1);
}

/**
 * The graph a live status move is judged on: live plus legacy next files, or for a pre-ship member
 * of change C, live plus C's revisions (`revisionGraph`), so an edge C adds to a shipped co-member
 * is in place for it.
 */
function liveMoveGraph(graph: MindPlanGraph, node: MindPlanNode): MindPlanGraph {
  const own = preShipChange(node);
  return own === null ? liveGraph(graph) : revisionGraph(graph, own);
}

/** Replace a node's outgoing edges in the in-memory graph with its current edge fields. */
function rebuildOutgoingEdges(graph: MindPlanGraph, node: MindPlanNode): void {
  graph.edges = graph.edges.filter((e) => e.source !== node.id);
  for (const type of ["belongs_to", "depends_on", "exposes", "leads_to", "mounts", "affects"] as const) {
    for (const target of node[type] ?? []) graph.edges.push({ source: node.id, target, type });
  }
}

/**
 * The in-memory effect of shipping the revision of `change`, field for field as shipRevision
 * writes it: live becomes the `withRevision` view (contract scalars, edges, claims, tests, role,
 * decisions), the revision is dropped, and sibling revisions stay (their deltas apply to the new
 * live). A validated walk sees at every later step what the real walk will see.
 */
function promoteInMemory(
  graph: MindPlanGraph,
  node: MindPlanNode,
  change: string,
  state: MindPlanNode["state"],
  shippedAt: string
): void {
  const view = withRevision(node, change);
  const next = view.next;
  if (!next) return;
  node.title = next.title;
  node.description = next.description;
  node.state = state;
  node.shipped_at = shippedAt;
  node.updated_at = shippedAt;
  for (const key of ["belongs_to", "depends_on", "exposes", "leads_to", "mounts", "implements"] as const) {
    const value = next[key];
    if (value && value.length > 0) node[key] = [...value];
    else delete node[key];
  }
  if (view.tests?.length) node.tests = [...view.tests];
  else delete node.tests;
  if (next.decisions?.length) node.decisions = [...next.decisions];
  else delete node.decisions;
  if (next.role) node.role = next.role;
  else if (revisionFor(node, change)?.role_removed) delete node.role;
  const rest = (node.open_revisions ?? []).filter((r) => r.change !== change);
  if (rest.length) node.open_revisions = rest;
  else delete node.open_revisions;
  // The loader's view: the only remaining revision fills `next`, none or several leave it unset.
  syncNextView(node);
  rebuildOutgoingEdges(graph, node);
}

/**
 * Validates every step of a plan in memory against a loaded graph, writing nothing.
 * Returns the first Blocked reason (naming the node and step), or null. `walk` (a scoped walk's
 * `walkClaims`) gives the ship gate the claims the walk's nodes hold after it; a single move
 * passes none and is judged against live.
 */
function simulateWalk(
  plan: WalkPlan[],
  decisionCtx: DecisionContext = createDecisionContext(projectRoot()),
  walk?: WalkClaims
): { blocked: string | null; warnings: string[] } {
  const graph = loadGraph();
  const root = projectRoot();
  const now = new Date().toISOString();
  const warnings = new Set<string>();
  const moving = plan.map((r) => r.node_id);
  for (const row of plan) {
    const stop = simulateRow(graph, root, row, now, decisionCtx, warnings, walk, moving);
    if (stop) {
      return { blocked: `Blocked: ${stop.reason} (at "${row.node_id}" -> ${stop.step})`, warnings: [...warnings] };
    }
  }
  return { blocked: null, warnings: [...warnings] };
}

/**
 * One row of a plan, on `graph` in place. A ship gate reads the nodes in `moving` as what they
 * will be, and a start gate those in `starting`: every row of a walk that is validated whole; in a
 * walk that skips what is blocked, the rows that still walk, with this one. The write reads the
 * same nodes (`applyWalk`).
 */
function simulateRow(
  graph: MindPlanGraph,
  root: string,
  row: WalkPlan,
  now: string,
  decisionCtx: DecisionContext,
  warnings: Set<string>,
  walk?: WalkClaims,
  moving: string[] = [row.node_id],
  starting: string[] = moving
): { step: string; reason: string } | null {
  const node = findNode(graph, row.node_id);
  for (const step of row.steps) {
    try {
      if (row.change) {
        const resolved = resolveRevisionStatusChange(graph, node, row.change, step);
        if (step === "ship") {
          assertCheckCleanForRevision(checkView(graph, moving), root, node, row.change, step, walk);
          assertDecisionForReview(graph, root, node, decisionCtx, row.change);
          const untested = untestedWarning(withRevision(node, row.change));
          if (untested) warnings.add(untested);
        }
        if (resolved.promote_next) {
          promoteInMemory(graph, node, row.change, resolved.state, now);
        } else {
          const rev = revisionFor(node, row.change)!;
          rev.state = resolved.state as typeof rev.state;
          if (resolved.state === "ready") rev.live_changed = [];
          if (node.next?.change === row.change) node.next.state = rev.state;
          if (step === "in-progress") assertStartable(checkView(graphUnder(graph, row.change), starting), root, node.id, row.change);
        }
        continue;
      }
      const live = liveMoveGraph(graph, node);
      const resolved = resolveStatusChange(live, findNode(live, row.node_id), step);
      if (step === "ship") {
        assertCheckCleanForNode(checkView(graph, moving), root, node, step, undefined, walk);
        assertDecisionForReview(graph, root, node, decisionCtx);
        const untested = untestedWarning(node);
        if (untested) warnings.add(untested);
      }
      node.state = resolved.state;
      if (resolved.ship) node.shipped_at = now;
      if (step === "in-progress") assertStartable(checkView(graph, starting), root, node.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { step, reason: message.replace(/^Blocked:\s*/, "") };
    }
  }
  return null;
}

/** A nudge in a ship reply: the node ships with no linked tests (SPEC §3.6). */
function untestedWarning(node: MindPlanNode): string | null {
  if (!isPipelineNodeType(node.type) || (node.tests?.length ?? 0) > 0) return null;
  return `tests: "${node.id}" ships with no linked tests; link the files that verify it with set_implementation_files({ node_id: "${node.id}", tests_add: [...] }).`;
}

type BlockedMember = { node_id: string; step: string; reason: string };

/** The rewrite advice in full on the first blocked batch item that carries it, a pointer on the rest. */
function shareBatchAdvice(results: BatchResult[]): void {
  const failed = results.filter((r) => typeof r.blocked === "string");
  const shared = shareWritingAdvice(failed.map((r) => ({ node_id: r.node_id, text: r.blocked as string })));
  failed.forEach((r, i) => (r.blocked = shared[i]));
}

/**
 * `simulateRow` on `graph` in place, for a walk that skips what is blocked: a ship is judged with
 * the rows that ship with it visible (`walk`) and a start with the rows that still walk
 * (`members`), as its write reads them. A batch's dry run passes neither: each item is judged
 * alone, as the batch writes it. A row touches only its own node and that node's outgoing edges,
 * so a blocked row puts back those two instead of the caller cloning the graph per row.
 */
function trialRow(
  graph: MindPlanGraph,
  root: string,
  row: WalkPlan,
  now: string,
  decisionCtx: DecisionContext,
  warnings: Set<string>,
  walk?: WalkClaims,
  members?: ReadonlySet<string>
): { step: string; reason: string } | null {
  const at = graph.nodes.findIndex((n) => n.id === row.node_id);
  const savedNode = at >= 0 ? structuredClone(graph.nodes[at]) : null;
  const savedEdges = graph.edges;
  const stop = simulateRow(graph, root, row, now, decisionCtx, warnings, walk, walkMembers(walk, row.node_id), startMembers(members, row.node_id));
  if (stop && savedNode) {
    graph.nodes[at] = savedNode;
    graph.edges = savedEdges;
  }
  return stop;
}

/**
 * Validates a walk that skips what is blocked. Every row starts out as a member, read by the
 * other rows' gates as what it will be. A pass tries each row; a member that did not walk leaves
 * (and its claims leave `walk`), and the rows are tried again without it, until a pass keeps every
 * member. A row can leave only because a member that left for good stood in its way, or because
 * a member it needs left that way: so each row that walked in some pass is then tried again with
 * the members that stayed, and comes back when every member still walks with it. The pass that is
 * returned judged each row with exactly the members the write keeps visible.
 */
function simulateSkippingBlocked(
  start: MindPlanGraph,
  plan: WalkPlan[],
  decisionCtx: DecisionContext
): { walkable: WalkPlan[]; blocked: BlockedMember[]; warnings: string[]; walk: WalkClaims; members: string[] } {
  const claims = walkClaims(start, plan);
  const walk = new Map(claims);
  const members = new Set(plan.map((row) => row.node_id));
  const walkedOnce = new Set<string>();
  const walkedIn = (pass: { walkable: WalkPlan[] }) => new Set(pass.walkable.map((row) => row.node_id));
  let pass: ReturnType<typeof skippingPass>;
  for (;;) {
    pass = skippingPass(start, plan, decisionCtx, walk, members);
    const walked = walkedIn(pass);
    for (const id of walked) walkedOnce.add(id);
    const left = [...members].filter((id) => !walked.has(id));
    if (left.length === 0) break;
    for (const id of left) {
      members.delete(id);
      walk.delete(id);
    }
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const { node_id: id } of plan) {
      if (members.has(id) || !walkedOnce.has(id)) continue;
      const wider = new Set([...members, id]);
      const widerWalk = new Map(walk);
      if (claims.has(id)) widerWalk.set(id, claims.get(id)!);
      const trial = skippingPass(start, plan, decisionCtx, widerWalk, wider);
      const walked = walkedIn(trial);
      if (![...wider].every((member) => walked.has(member))) continue;
      members.add(id);
      if (claims.has(id)) walk.set(id, claims.get(id)!);
      pass = trial;
      grew = true;
    }
  }
  return { ...pass, walk, members: [...members] };
}

function skippingPass(
  start: MindPlanGraph,
  plan: WalkPlan[],
  decisionCtx: DecisionContext,
  walk: WalkClaims,
  members: ReadonlySet<string>
): { walkable: WalkPlan[]; blocked: BlockedMember[]; warnings: string[] } {
  const graph = structuredClone(start);
  const root = projectRoot();
  const now = new Date().toISOString();
  const warnings = new Set<string>();
  const walkable: WalkPlan[] = [];
  const blockedRows: BlockedMember[] = [];
  for (const row of plan) {
    const rowWarnings = new Set<string>();
    const stop = trialRow(graph, root, row, now, decisionCtx, rowWarnings, walk, members);
    if (stop) {
      blockedRows.push({ node_id: row.node_id, ...stop });
      continue;
    }
    walkable.push(row);
    for (const w of rowWarnings) warnings.add(w);
  }
  return { walkable, blocked: blockedRows, warnings: [...warnings] };
}

/** Every transition a plan makes, one `id: from -> to` line per step. */
function describePlan(plan: WalkPlan[], graph: MindPlanGraph): string[] {
  const lines: string[] = [];
  for (const row of plan) {
    let from = activeState(findNode(graph, row.node_id), row.change);
    for (const step of row.steps) {
      lines.push(`${row.node_id}: ${from} -> ${step}`);
      from = step;
    }
  }
  return lines;
}



const WARNING_CAP = 10;

function capWarnings(warnings: Iterable<string>): string[] {
  const list = [...new Set(warnings)];
  if (list.length <= WARNING_CAP) return list;
  return [...list.slice(0, WARNING_CAP), `... ${list.length - WARNING_CAP} more warning(s); run run_check for all.`];
}

/** One line per node: `id: from -> to`, `to` being the revision's state while it is open. */
function statusLine(row: Record<string, unknown>): string {
  // A ship lands on live: show live's state, never a sibling revision's that the reply also carries.
  const to = row.promoted_next
    ? String(row.new_state)
    : (row.revision_state as string | undefined) ?? (row.next_state as string | null) ?? String(row.new_state);
  return `${String(row.node_id)}: ${String(row.previous_state)} -> ${to}`;
}

/**
 * Writes a validated scoped walk, one step at a time, and returns its lines and changed files.
 * Each ship gate reads `walk`, the claims the validation judged the walk's nodes by, and each start
 * gate `starting`, the nodes the validation kept visible at a start: every row of a walk validated
 * whole, and the rows that still walk in one that skips what is blocked.
 */
function applyWalk(
  args: StatusArgs,
  graph: MindPlanGraph,
  plan: WalkPlan[],
  simWarnings: string[],
  decisionCtx: DecisionContext,
  walk: WalkClaims,
  starting: string[]
): Record<string, unknown> {
  gateWrite(graph, plan.map((row) => row.node_id), "update_node_status");
  const lines: string[] = [];
  const changed = new Set<string>();
  const warnings = new Set<string>(simWarnings);
  let last: Record<string, unknown> = {};
  const reset: Record<string, unknown>[] = [];
  for (const row of plan) {
    let first: Record<string, unknown> | null = null;
    for (const step of row.steps) {
      try {
        last = applyOneStatus({ node_id: row.node_id, new_status: step, change: row.change, decisionCtx, walk, starting });
      } catch (err) {
        // A step the validation could not foresee (a ship that hit conflicts): name what was written.
        throw withWroteLine(err, changed);
      }
      first = first ?? last;
      for (const f of (last.changed_files as string[] | undefined) ?? []) changed.add(f);
      for (const r of (last.reset as Record<string, unknown>[] | undefined) ?? []) reset.push({ node_id: row.node_id, ...r });
    }
    lines.push(statusLine({ ...last, previous_state: first!.previous_state }));
  }
  return {
    ordered: true,
    scope: args.scope,
    ...(args.scope === "change" ? { change: args.change } : {}),
    lines,
    changed_files: [...changed],
    ...(reset.length ? { reset } : {}),
    ...(warnings.size ? { warnings: capWarnings(warnings) } : {}),
    ...(Array.isArray(last.capabilities_recomputed) && last.capabilities_recomputed.length
      ? { capabilities_recomputed: last.capabilities_recomputed }
      : {}),
  };
}

/**
 * After a state write: recompute stability and Capability states, persist the nodes that changed,
 * and refresh the map. Returns the synced paths and the reply's `*_recomputed` lists.
 */
function recomputeAndSync(graph: MindPlanGraph): {
  synced: string[];
  recomputed: { capabilities_recomputed?: { id: string; state: string }[] };
} {
  const changedStability = recomputeStability(graph);
  const changedCapabilities = recomputeCapabilityStates(graph);
  const synced = syncNodes([...changedStability, ...changedCapabilities]);
  refreshPersistedMap();
  return {
    synced,
    recomputed: changedCapabilities.length
      ? { capabilities_recomputed: changedCapabilities.map((j) => ({ id: j.id, state: j.state })) }
      : {},
  };
}

function walkSkippingBlocked(
  args: StatusArgs,
  graph: MindPlanGraph,
  plan: WalkPlan[],
  decisionCtx: DecisionContext
): Record<string, unknown> {
  const sim = simulateSkippingBlocked(graph, plan, decisionCtx);
  const shared = shareWritingAdvice(sim.blocked.map((b) => ({ node_id: b.node_id, text: b.reason })));
  sim.blocked.forEach((b, i) => (b.reason = shared[i]));
  if (args.dry_run) {
    return {
      dry_run: true,
      scope: args.scope,
      ...(args.scope === "change" ? { change: args.change } : {}),
      plan: describePlan(sim.walkable, graph),
      blocked: sim.blocked,
      ...(sim.warnings.length ? { warnings: capWarnings(sim.warnings) } : {}),
    };
  }
  if (sim.walkable.length === 0 && sim.blocked.length > 0) {
    const reasons = sim.blocked.map((b) => `- "${b.node_id}" -> ${b.step}: ${b.reason}`).join("\n");
    throw blocked(`no node of this walk can move; nothing was written.\n${reasons}`);
  }
  return {
    ...applyWalk(args, graph, sim.walkable, sim.warnings, decisionCtx, sim.walk, sim.members),
    ...(sim.blocked.length ? { blocked: sim.blocked } : {}),
  };
}

export function updateNodeStatus(args: StatusArgs): Record<string, unknown> {
  if (args.new_status === "discard") return discard(args);
  return withUnmappedPruned(args, applyStatusUpdate(args));
}

/**
 * After a call that ships (SPEC §1.8): the files that gained a shipped owner, or left the disk,
 * leave the unmapped list, and the list is named in `changed_files` when that changed it. A
 * project with no list, a dry run, and a call that ships nothing return the result as it is.
 */
function withUnmappedPruned(args: StatusArgs, result: Record<string, unknown>): Record<string, unknown> {
  const ships = args.new_status === "ship" || (args.revisions ?? []).some((r) => r.new_status === "ship");
  if (!ships || args.dry_run === true) return result;
  const root = projectRoot();
  if (!readUnmapped(root)?.length) return result;
  const pruned = pruneUnmapped({ shippedOwned: shippedOwnedFiles(loadGraph(), root), root });
  if (!pruned) return result;
  return { ...result, changed_files: changedFiles([...((result.changed_files as string[] | undefined) ?? []), pruned]) };
}

function applyStatusUpdate(args: StatusArgs): Record<string, unknown> {
  const normalized = normalizeStatusArgs(args);

  if (normalized.mode === "scope") {
    const graph = loadGraph();
    const { rows: nodes, needsChangeWalk } = selectScopedNodes(graph, args);
    const plan: WalkPlan[] = nodes
      .map(({ node: n, change }) => ({
        node_id: n.id,
        ...(change ? { change } : {}),
        steps: stepsToTarget(n, args.new_status!, change),
      }))
      .filter((row) => row.steps.length > 0);
    const leftInPlace = needsChangeWalk.length
      ? {
          needs_change_walk: needsChangeWalk,
          ...(plan.length === 0 ? { note: noNodeMovedNote(needsChangeWalk, args.new_status!) } : {}),
        }
      : {};
    // One decision context (config + git probe) serves the validation and every step.
    const decisionCtx = createDecisionContext(projectRoot());
    if (args.skip_blocked === true) {
      return { ...walkSkippingBlocked(args, graph, plan, decisionCtx), ...leftInPlace };
    }
    // The ship gate judges the nodes this walk ships by their claims after it: only the end state is written.
    const walk = walkClaims(graph, plan);
    const sim = simulateWalk(plan, decisionCtx, walk);
    if (args.dry_run) {
      return {
        dry_run: true,
        scope: args.scope,
        ...(args.scope === "change" ? { change: args.change } : {}),
        plan: describePlan(plan, graph),
        blocked: sim.blocked,
        ...leftInPlace,
        ...(sim.warnings.length ? { warnings: capWarnings(sim.warnings) } : {}),
      };
    }
    if (sim.blocked) {
      throw new Error(
        `${sim.blocked}. Nothing was written: the whole walk is validated before the first transition.`
      );
    }
    return { ...applyWalk(args, graph, plan, sim.warnings, decisionCtx, walk, plan.map((row) => row.node_id)), ...leftInPlace };
  }

  if (normalized.mode === "single") {
    const item = normalized.items[0];
    if (args.dry_run) {
      const graph = loadGraph();
      let plan: WalkPlan[];
      try {
        const change = revisionChangeFor(findNode(graph, item.node_id), item.new_status, item.change);
        plan = [{ node_id: item.node_id, ...(change ? { change } : {}), steps: [item.new_status] }];
      } catch (err) {
        throw withHintsError(err, [item], graph);
      }
      const sim = simulateWalk(plan);
      return {
        dry_run: true,
        plan: describePlan(plan, graph),
        blocked: sim.blocked ? withHints(sim.blocked, [item], graph) : null,
        ...(sim.warnings.length ? { warnings: capWarnings(sim.warnings) } : {}),
      };
    }
    try {
      gateWrite(null, [item.node_id], "update_node_status");
      return applyOneStatus({ ...item });
    } catch (err) {
      throw withWroteLine(withHintsError(err, [item]));
    }
  }

  const ordered = orderStatusRevisions(normalized.items);
  if (args.dry_run) return dryRunBatch(ordered);
  try {
    gateWrite(null, ordered.map((i) => i.node_id), "update_node_status");
  } catch (err) {
    throw withHintsError(err, ordered);
  }

  // Every item is tried, in tier order, on the graph as the earlier items left it.
  const applied: Record<string, unknown>[] = [];
  const results: BatchResult[] = [];
  // Files a Blocked item wrote before it Blocked (a ship that persisted its conflicts).
  const blockedWrites = new Set<string>();
  const decisionCtx = createDecisionContext(projectRoot());
  const blockedItems: { result: BatchResult; rev: StatusRevision }[] = [];
  for (const rev of ordered) {
    try {
      const row = applyOneStatus({ ...rev, decisionCtx });
      applied.push(row);
      const change = (row.change as string | undefined) ?? rev.change;
      results.push({ node_id: rev.node_id, ...(change ? { change } : {}), ok: true, line: statusLine(row) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const f of writtenFilesOf(err)) blockedWrites.add(f);
      const result: BatchResult = {
        node_id: rev.node_id,
        ...(rev.change ? { change: rev.change } : {}),
        ok: false,
        blocked: message,
      };
      results.push(result);
      blockedItems.push({ result, rev });
    }
  }
  // The change hints read the graph once, as the batch left it.
  const hintGraph = blockedItems.length > 0 ? loadHintGraph() : null;
  for (const { result, rev } of blockedItems) result.blocked = withHints(result.blocked!, [rev], hintGraph);
  shareBatchAdvice(results);
  if (applied.length === 0) {
    const text = batchBlocked(ordered, results, hintGraph);
    if (blockedWrites.size === 0) throw new Error(text);
    throw withWrittenFiles(
      new Error(wroteLine(text.replace("; nothing was written.", "."), blockedWrites)),
      [...blockedWrites]
    );
  }
  const changed = new Set<string>(blockedWrites);
  const warnings = new Set<string>();
  for (const row of applied) {
    const files = row.changed_files;
    if (Array.isArray(files)) {
      for (const file of files) changed.add(String(file));
    }
    const rowWarnings = row.warnings;
    if (Array.isArray(rowWarnings)) {
      for (const w of rowWarnings) warnings.add(String(w));
    }
  }
  const last = applied[applied.length - 1] ?? {};
  return {
    ordered: true,
    // Batches keep going past a Blocked item: say so at the top, not only per result.
    ...(blockedItems.length > 0 ? { partial: true, blocked_count: blockedItems.length } : {}),
    results,
    lines: applied.map(statusLine),
    changed_files: [...changed],
    ...(warnings.size ? { warnings: capWarnings(warnings) } : {}),
    ...(Array.isArray(last.capabilities_recomputed) && last.capabilities_recomputed.length
      ? { capabilities_recomputed: last.capabilities_recomputed }
      : {}),
  };
}

/** One batch item's outcome: its line when it moved, its Blocked reason (with the change hint) when not. */
type BatchResult = { node_id: string; change?: string; ok: boolean; line?: string; blocked?: string };

const HINT_PREFIX = "To move the whole change:";

/** The Blocked of a batch where no item moved: every item's reason, then the change hints. */
function batchBlocked(ordered: StatusRevision[], results: BatchResult[], graph: MindPlanGraph | null): string {
  const reasons = results
    .filter((r) => !r.ok)
    .map((r) => {
      const item =
        ordered.find((i) => i.node_id === r.node_id && i.change === r.change) ??
        ordered.find((i) => i.node_id === r.node_id);
      const reason = (r.blocked ?? "").split(`\n${HINT_PREFIX}`)[0].replace(/^Blocked:\s*/, "");
      return `- "${r.node_id}" -> ${item?.new_status ?? "?"}: ${reason}`;
    })
    .join("\n");
  return withHints(`Blocked: no item of this batch could move; nothing was written.\n${reasons}`, ordered, graph);
}

/**
 * A batch dry run: each item is validated on the graph as the items before it would leave it (a
 * blocked item leaves it unchanged), writing nothing. `blocked` is null when every item passes.
 * One working copy carries the simulation: a row touches only its own node (and that node's
 * outgoing edges), so a blocked row restores those instead of cloning the graph per item.
 */
function dryRunBatch(ordered: StatusRevision[]): Record<string, unknown> {
  // The change hints describe the graph as it is on disk; the simulation runs on one copy of it.
  const loaded = loadGraph();
  const graph = structuredClone(loaded);
  const root = projectRoot();
  const now = new Date().toISOString();
  const decisionCtx = createDecisionContext(root);
  const warnings = new Set<string>();
  const plan: string[] = [];
  const results: BatchResult[] = [];
  for (const item of ordered) {
    let row: WalkPlan;
    try {
      const change = revisionChangeFor(findNode(graph, item.node_id), item.new_status, item.change);
      row = { node_id: item.node_id, ...(change ? { change } : {}), steps: [item.new_status] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ node_id: item.node_id, ...(item.change ? { change: item.change } : {}), ok: false, blocked: withHints(message, [item], loaded) });
      continue;
    }
    const [line] = describePlan([row], graph);
    const rowWarnings = new Set<string>();
    const stop = trialRow(graph, root, row, now, decisionCtx, rowWarnings);
    const change = row.change ?? item.change;
    if (stop) {
      results.push({
        node_id: item.node_id,
        ...(change ? { change } : {}),
        ok: false,
        blocked: withHints(`Blocked: ${stop.reason}`, [item], loaded),
      });
      continue;
    }
    plan.push(line);
    results.push({ node_id: item.node_id, ...(change ? { change } : {}), ok: true, line });
    for (const w of rowWarnings) warnings.add(w);
  }
  shareBatchAdvice(results);
  return {
    dry_run: true,
    plan,
    results,
    blocked: results.every((r) => r.ok) ? null : batchBlocked(ordered, results, loaded).replace(
      "no item of this batch could move; nothing was written.",
      plan.length === 0 ? "no item of this batch could move." : "these items would not move:"
    ),
    ...(warnings.size ? { warnings: capWarnings(warnings) } : {}),
  };
}

/** Targets a scoped change walk takes; a Blocked move to one of them gets the change hint. */
const HINT_TARGETS = new Set(["ready", "in-progress", "ship"]);

/** The graph the change hints read, loaded once per reply; null when it does not load. */
function loadHintGraph(): MindPlanGraph | null {
  try {
    return loadGraph();
  } catch {
    return null;
  }
}

/**
 * The one-call way to move the change a node's move belongs to (a revision's change, or a
 * pre-ship node's change); null when the node is in no change or the target is not walkable.
 */
function changeHint(item: StatusRevision, graph: MindPlanGraph | null): string | null {
  if (!HINT_TARGETS.has(item.new_status) || !graph) return null;
  let node: MindPlanNode;
  try {
    node = findNode(graph, item.node_id);
  } catch {
    return null;
  }
  if (!isPipelineNodeType(node.type)) return null;
  let revision: string | undefined;
  let change: string | undefined;
  if (!node.shipped_at) {
    change = node.change || undefined;
  } else {
    revision = pickRevision(node, item.change || undefined, { strict: false }).change ?? undefined;
    change = revision;
  }
  if (!change) return null;
  void revision;
  return `${HINT_PREFIX} update_node_status({ scope: "change", change: "${change}", new_status: "${item.new_status}" })`;
}

/** A Blocked message ending with the change hint of each item that belongs to a change. */
function withHints(message: string, items: StatusRevision[], graph: MindPlanGraph | null): string {
  if (!message.startsWith("Blocked:")) return message;
  const hints = [...new Set(items.map((item) => changeHint(item, graph)).filter((h): h is string => h !== null))];
  return hints.length ? `${message.trimEnd()}\n${hints.join("\n")}` : message;
}

/** `withHints` on a thrown Blocked; any other error passes through. */
function withHintsError(err: unknown, items: StatusRevision[], graph?: MindPlanGraph): unknown {
  if (!(err instanceof Error) || !err.message.startsWith("Blocked:")) return err;
  return withWrittenFiles(new Error(withHints(err.message, items, graph ?? loadHintGraph())), writtenFilesOf(err));
}

/** A Blocked reply carries no changed_files: name the files written before the Block in its text. */
function wroteLine(message: string, files: Iterable<string>): string {
  const list = [...new Set(files)];
  return list.length ? `${message.trimEnd()}\nWrote: ${list.join(", ")}.` : message;
}

/** The error with a `Wrote:` line for the files written before it (none: the error as is). */
function withWroteLine(err: unknown, earlier: Iterable<string> = []): unknown {
  if (!(err instanceof Error)) return err;
  const files = [...new Set([...earlier, ...writtenFilesOf(err)])];
  if (files.length === 0) return err;
  return withWrittenFiles(new Error(wroteLine(err.message, files)), files);
}

/**
 * The nodes a ship gate reads as what they will be: the node that ships and, in a scoped walk,
 * every other node the walk ships. The walk is validated with all its members visible, and it
 * writes them one at a time: a member whose turn has not come is still a plan on disk, and the
 * ship gate judges imports into the shipping node's files from that member's files (an importer
 * whose revision of this change adds the edge), so the write has to see it as the validation did.
 */
function walkMembers(walk: WalkClaims | undefined, nodeId: string): string[] {
  return walk ? [...new Set([...walk.keys(), nodeId])] : [nodeId];
}

/** The nodes a start gate reads as what they will be: the node that starts and the rows of its walk; alone in a single move. */
function startMembers(members: Iterable<string> | undefined, nodeId: string): string[] {
  return members ? [...new Set([...members, nodeId])] : [nodeId];
}

function applyOneStatus(args: {
  node_id: string;
  new_status: string;
  /** Which open revision moves (optional when the node has at most one). */
  change?: string;
  /** Shared by the steps of one call so config and the git probe are read once. */
  decisionCtx?: DecisionContext;
  /** A scoped walk's claims after it (`walkClaims`) for the ship gate; a single move has none. */
  walk?: WalkClaims;
  /** The rows of a scoped walk, read at a start gate as its validation read them; a single move has none. */
  starting?: string[];
}): Record<string, unknown> {
  const { node_id, new_status } = args;
  const graph = loadGraph();
  const node = findNode(graph, node_id);
  const change = revisionChangeFor(node, new_status, args.change);
  if (change) return applyRevisionStatus({ ...args, change }, graph, node);

  // A live move (pre-ship, a Bug, or a retirement) is judged with no change's revision visible,
  // except that a pre-ship member of a change sees that change's revisions (`liveMoveGraph`).
  const live = liveMoveGraph(graph, node);
  const resolved = resolveStatusChange(live, findNode(live, node_id), new_status);
  // Ship runs the check's import, ownership, and test-presence rules on this node's files, and the
  // decision gate; a start may not claim another owner's file (SPEC §5.2).
  const warnings: string[] = [];
  if (new_status === "ship") {
    assertCheckCleanForNode(checkView(graph, walkMembers(args.walk, node_id)), projectRoot(), node, new_status, undefined, args.walk);
    assertDecisionForReview(graph, projectRoot(), node, args.decisionCtx);
    const untested = untestedWarning(node);
    if (untested) warnings.push(untested);
  }
  if (new_status === "in-progress") {
    const view = checkView(structuredClone(liveMoveGraph(graph, node)), startMembers(args.starting, node_id));
    const moved = view.nodes.find((n) => n.id === node_id);
    if (moved) moved.state = "in-progress";
    assertStartable(view, projectRoot(), node_id);
  }

  const previous = node.state;
  const now = new Date().toISOString();
  const removed: string[] = [];

  if (resolved.ship) {
    // A shipped node is no longer an open revision: its change membership ends here.
    writeChangeFrontmatter(node, {
      change: node.change ? "" : undefined,
      change_ref: node.change_ref ? "" : undefined,
    });
    node.shipped_at = now;
    node.state = resolved.state;
    node.updated_at = now;
    patchFrontmatter(node);
    // The shipped node shows its current state; its Atomic Ops ledger stays in git.
    stripLiveAtomicOps(node);
    // Once shipped, an attributed file is simply part of its owner's folder.
    if (node.attributed?.length) clearAttributed(node);
  } else {
    const retiring = RETIRE_STATES.has(resolved.state);
    node.state = resolved.state;
    node.updated_at = now;
    patchFrontmatter(node);
    if (retiring && isPipelineNodeType(node.type)) {
      // A retired node keeps no open revision: every revision folder goes with it.
      for (const c of openChanges(node)) removed.push(...discardRevision(node, c).changed_files);
    }
  }

  const { synced, recomputed } = recomputeAndSync(graph);

  const files = [territoryPath(node, "current"), ...removed, ...synced];

  return {
    node_id,
    previous_state: previous,
    new_state: node.state,
    shipped_at: node.shipped_at,
    promoted_next: false,
    ...(warnings.length ? { warnings: capWarnings(warnings) } : {}),
    ...recomputed,
    changed_files: changedFiles(files),
    ...mutationTail(loadGraph(), node_id),
  };
}

function applyRevisionStatus(
  args: { node_id: string; new_status: string; change: string; decisionCtx?: DecisionContext; walk?: WalkClaims; starting?: string[] },
  graph: MindPlanGraph,
  node: MindPlanNode
): Record<string, unknown> {
  const { node_id, new_status, change } = args;
  const root = projectRoot();
  const resolved = resolveRevisionStatusChange(graph, node, change, new_status);
  const warnings: string[] = [];
  if (new_status === "ship") {
    assertCheckCleanForRevision(checkView(graph, walkMembers(args.walk, node_id)), root, node, change, new_status, args.walk);
    assertDecisionForReview(graph, root, node, args.decisionCtx, change);
    const untested = untestedWarning(withRevision(node, change));
    if (untested) warnings.push(untested);
  }
  if (new_status === "in-progress") {
    const view = checkView(structuredClone(graphUnder(graph, change)), startMembers(args.starting, node_id));
    const moved = view.nodes.find((n) => n.id === node_id);
    const rev = moved && revisionFor(moved, change);
    if (rev) rev.state = "in-progress";
    // A scoped walk judged this start with its rows visible; a single move drops the node's other plans again.
    assertStartable(args.starting ? view : checkView(view), root, node_id, change);
  }

  const previous = revisionFor(node, change)!.state;
  const now = new Date().toISOString();
  let files: string[];
  let reset: { change: string; live_changed: string[] }[] = [];
  let promoted = false;
  if (resolved.promote_next) {
    const shipped = shipRevision(node, change, { now, newState: resolved.state as ProductionState });
    files = shipped.changed_files;
    reset = shipped.reset;
    // The node's change log (SPEC §3.7): revised with the why, or linked with the edges.
    const r = shipped.revision;
    const edgeSummary = Object.entries(r.edges)
      .flatMap(([type, d]) => [...(d?.add ?? []).map((t) => `+${type} ${t}`), ...(d?.remove ?? []).map((t) => `-${type} ${t}`)])
      .join(", ");
    const why = shipped.onlyEdges
      ? [edgeSummary || "edges unchanged", r.why].filter(Boolean).join("; ")
      : r.why ?? "(no reason recorded)";
    files.push(...writeLogEntry(node, { change, kind: shipped.onlyEdges ? "linked" : "revised", why }));
    promoted = true;
    rebuildOutgoingEdges(graph, node);
  } else if (isNextPipelineState(resolved.state)) {
    files = writeRevisionState(node, change, resolved.state).changed_files;
  } else {
    throw blocked(`"${resolved.state}" is not a revision state; a revision moves draft -> ready -> in-progress -> ship.`);
  }

  const { synced, recomputed } = recomputeAndSync(graph);
  const revisionState = revisionFor(node, change)?.state;
  return {
    node_id,
    change,
    previous_state: previous,
    new_state: node.state,
    ...(revisionState ? { revision_state: revisionState } : {}),
    shipped_at: node.shipped_at,
    promoted_next: promoted,
    ...(reset.length ? { reset } : {}),
    ...(warnings.length ? { warnings: capWarnings(warnings) } : {}),
    ...recomputed,
    changed_files: changedFiles([...files, ...synced]),
    ...mutationTail(loadGraph(), node_id),
  };
}

/** CLI `force-unship` (SPEC §10): recovery from a mistaken ship, confirmed by a person. */
export function forceUnship(args: {
  node_id: string;
  confirm: string;
  new_status?: "draft" | "ready" | "in-progress";
}): Record<string, unknown> {
  const { node_id, confirm, new_status } = args;
  const graph = loadGraph();
  const node = findNode(graph, node_id);
  const open = openChanges(node);
  if (open.length > 0) {
    throw blocked(`"${node_id}" has open revisions (${open.map((c) => `"${c}"`).join(", ")}); ship or discard each first.`);
  }
  const target = new_status ?? "ready";
  const previous = node.state;
  const liveBefore = readMarkdown(node, "current");
  const freshOps = freshLiveAtomicOps(node);
  const now = new Date().toISOString();
  try {
    resolveForceUnship(graph, node, target, confirm);
    delete node.shipped_at;
    node.state = target;
    node.updated_at = now;
    patchFrontmatter(node, "current", { clearShippedAt: true });
  } catch (err) {
    if (freshOps) writeMarkdown(node, liveBefore, "current");
    throw err;
  }
  const { synced, recomputed } = recomputeAndSync(graph);
  return {
    node_id,
    previous_state: previous,
    new_state: node.state,
    shipped_at: null,
    force_unship: true,
    ...recomputed,
    changed_files: changedFiles([territoryPath(node), ...synced]),
  };
}

/** An edge from a node that stays to a node a discard removes. */
type Pointer = { source: string; type: string; target: string; where: string };

function pointersInto(graph: MindPlanGraph, going: Set<string>, change: string): Pointer[] {
  const out: Pointer[] = [];
  for (const n of graph.nodes) {
    if (going.has(n.id)) continue;
    const live = n as unknown as Record<string, string[] | undefined>;
    for (const type of EDGE_TYPES) {
      for (const target of live[type] ?? []) if (going.has(target)) out.push({ source: n.id, type, target, where: "live" });
    }
    for (const rev of n.open_revisions ?? []) {
      if (rev.change === change) continue;
      for (const [type, delta] of Object.entries(rev.edges)) {
        for (const target of delta?.add ?? []) {
          if (going.has(target)) out.push({ source: n.id, type, target, where: `revision "${rev.change}"` });
        }
      }
    }
  }
  return out;
}

/**
 * `discard` (SPEC §4.5 Discard): one revision (`node_id` + `change`), or with `scope: "change"` a
 * whole change: its open revisions and its never-shipped nodes with their decisions. Blocked,
 * writing nothing, while a node that stays points at one that goes.
 */
function discard(args: StatusArgs): Record<string, unknown> {
  const graph = loadGraph();
  if (args.scope === undefined) {
    if (!args.node_id) throw blocked('discard needs node_id and change, or scope "change" with change.');
    const node = findNode(graph, args.node_id);
    if (!node.shipped_at) {
      throw blocked(`"${node.id}" has not shipped, so it has no revision to discard. Cancel it with new_status: "cancelled", or discard its whole change.`);
    }
    const change = resolveRevisionChange(node, args.change);
    if (!change) throw blocked(`"${node.id}" has no open revision to discard.`);
    gateWrite(graph, [node.id], "update_node_status");
    if (args.dry_run) return { dry_run: true, plan: [`${node.id}: revision "${change}" -> discard`], blocked: null };
    const files = discardRevision(node, change).changed_files;
    refreshPersistedMap();
    return { node_id: node.id, change, discarded: true, changed_files: changedFiles(files), ...mutationTail(loadGraph(), node.id) };
  }
  const change = args.change!;
  const members = changeMembers(graph, change).map((n) => findNode(graph, n.id));
  const revised = graph.nodes.filter((n) => n.shipped_at && revisionFor(n, change));
  const preShip = members.filter((n) => !n.shipped_at);
  if (revised.length === 0 && preShip.length === 0) throw blocked(`change "${change}" has no members: nothing to discard.`);
  gateWrite(graph, [...revised, ...preShip].map((n) => n.id), "update_node_status");
  const going = new Set(preShip.map((n) => n.id));
  const problems = pointersInto(graph, going, change).map(
    (p) => `"${p.source}" ${p.type} "${p.target}" (${p.where}) points at a node this discard removes: link_nodes({ source_id: "${p.source}", target_id: "${p.target}", edge_type: "${p.type}", remove: true }).`
  );
  if (problems.length > 0) throw blocked(`discard of change "${change}" wrote nothing: ${problems.join(" ")}`);
  if (args.dry_run) {
    return { dry_run: true, change, plan: [...revised.map((n) => `${n.id}: revision "${change}" -> discard`), ...preShip.map((n) => `${n.id}: node -> discard`)], blocked: null };
  }
  const claimed = new Set(expandClaims(preShip.flatMap((n) => n.implements ?? [])));
  const files: string[] = [];
  for (const node of revised) files.push(...discardRevision(node, change).changed_files);
  for (const node of preShip) files.push(...removeNode(node));
  const { synced } = recomputeAndSync(loadGraph());
  files.push(...synced);
  const root = projectRoot();
  const stillClaimed = new Set(expandClaims(loadGraph().nodes.filter((n) => isPipelineNodeType(n.type)).flatMap((n) => n.implements ?? [])));
  const unclaimed = [...claimed].filter((f) => !stillClaimed.has(f) && fs.existsSync(path.join(root, f))).sort();
  return {
    change,
    discarded: { revisions: revised.map((n) => n.id), nodes: preShip.map((n) => n.id) },
    ...(unclaimed.length ? { unclaimed_files: unclaimed } : {}),
    changed_files: changedFiles(files),
  };
}
