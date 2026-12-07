/**
 * Assess a change's impact — owned by i-assess-impact: get_blast_radius (SPEC §9.3) for a node or a
 * whole change (its members, the nodes it adds, and the shipped nodes it revises).
 */

import { type MindPlanGraph, type MindPlanNode } from "../../foundations/f-domain-model/types.js";
import { loadGraph } from "../../foundations/f-territory-store/store.js";
import { blocked, findNode, isRevisionOf, liveGraph } from "../../foundations/f-compiler-rules/rules.js";
import { graphUnder } from "../../foundations/f-revision-model/index.js";
import { nodeDecisions } from "../../foundations/f-graph-search/decisions.js";
import {
  BlastRadiusDecision,
  DependentDecisionsSummary,
  VIA_ORDER,
  buildBlastRadiusPayload,
  namedRevisionChange,
  summarizeBlastRadius,
  type BlastDetail,
} from "../../foundations/f-plan-views/views.js";

/** get_blast_radius: the summary by default, every row with `detail: "full"`. */
export function getBlastRadius(args: {
  node_id?: string;
  change?: string;
  include_retired?: boolean;
  include_dependent_decisions?: boolean;
  detail?: BlastDetail;
}): Record<string, unknown> {
  const { graph, payload } = blastRadiusOn(args);
  if (args.detail === "full") return { detail: "full", ...payload };
  return summarizeBlastRadius(graph, payload);
}

function blastRadiusOn(args: {
  node_id?: string;
  change?: string;
  include_retired?: boolean;
  include_dependent_decisions?: boolean;
}): { graph: MindPlanGraph; payload: Record<string, unknown> } {
  if (args.node_id === undefined && args.change === undefined) {
    throw blocked('get_blast_radius takes "node_id", "change", or both (a node\'s revision of that change).');
  }
  const graph = loadGraph();
  const opts = {
    include_retired: args.include_retired,
    include_dependent_decisions: args.include_dependent_decisions,
  };
  if (args.node_id === undefined) {
    return { graph: changeGraph(graph, args.change!), payload: buildChangeBlastRadiusPayload(graph, args.change!, opts) };
  }
  const live = findNode(graph, args.node_id);
  if (args.change === undefined) return { graph, payload: buildBlastRadiusPayload(graph, live, opts) };
  // That node's revision of the change, judged on the graph the change would ship into.
  const change = namedRevisionChange(live, args.change);
  const under = changeGraph(graph, change);
  return { graph: under, payload: { ...buildBlastRadiusPayload(under, findNode(under, live.id), opts), change } };
}

/** Live with every revision of `change` applied, plans included: a read shows what the change will be. */
function changeGraph(graph: MindPlanGraph, change: string): MindPlanGraph {
  return graphUnder(liveGraph(graph), change);
}

/** A node's direct dependents: active nodes with a depends_on, exposes, or mounts edge to it. */
function directDependents(graph: MindPlanGraph, id: string): number {
  const sources = new Set(
    graph.edges.filter((e) => e.target === id && (e.type === "depends_on" || e.type === "exposes" || e.type === "mounts")).map((e) => e.source)
  );
  return [...sources].filter((s) => {
    const n = graph.nodes.find((x) => x.id === s);
    return n && n.state !== "cancelled" && n.state !== "deprecated";
  }).length;
}

/**
 * Blast radius of a whole change: the radii of its members (each shipped node's revision of it and
 * each unshipped node carrying it) merged on the graph with the change applied. `affected` keeps each
 * node's smallest distance and leaves out the members; files group by owner. `new_nodes` are the
 * members that have not shipped; `revised` the shipped ones, with their direct dependents.
 */
export function buildChangeBlastRadiusPayload(
  graph: MindPlanGraph,
  change: string,
  opts: { include_retired?: boolean; include_dependent_decisions?: boolean } = {}
): Record<string, unknown> {
  graph = changeGraph(graph, change);
  const members: MindPlanNode[] = graph.nodes.filter((n) => isRevisionOf(n, change));
  if (members.length === 0) {
    throw blocked(`change "${change}" has no members: no open revision of it and no unshipped node carrying it.`);
  }
  const memberIds = new Set(members.map((m) => m.id));
  const affected = new Map<string, { id: string; type: string; state: string; distance: number }>();
  const capabilities = new Set<string>();
  const files = new Map<string, { owner_id: string; owner_type: string; via: Set<string>; files: Set<string> }>();
  const decisions = new Map<string, BlastRadiusDecision>();
  const dependentHolders = new Map<string, { count: number; distance: number }>();
  const tests = new Set<string>();
  for (const member of members) {
    const one = buildBlastRadiusPayload(graph, member, opts);
    for (const row of one.affected as { id: string; type: string; state: string; distance: number }[]) {
      if (memberIds.has(row.id)) continue;
      const prev = affected.get(row.id);
      if (!prev || row.distance < prev.distance) affected.set(row.id, row);
    }
    for (const j of one.capabilities_at_risk as string[]) capabilities.add(j);
    for (const group of one.affected_files as {
      owner_id: string;
      owner_type: string;
      via: string[];
      files: string[];
    }[]) {
      let merged = files.get(group.owner_id);
      if (!merged) {
        merged = { owner_id: group.owner_id, owner_type: group.owner_type, via: new Set(), files: new Set() };
        files.set(group.owner_id, merged);
      }
      for (const v of group.via) merged.via.add(v);
      for (const f of group.files) merged.files.add(f);
    }
    for (const t of one.tests as string[]) tests.add(t);
    // Each holder that is not a member counts once, at its smallest distance from any member.
    const distances = new Map(
      (one.affected as { id: string; distance: number }[]).map((row) => [row.id, row.distance])
    );
    const counts = new Map<string, number>();
    for (const row of one.decisions as BlastRadiusDecision[]) {
      if (row.via === "dependent") counts.set(row.node_id, (counts.get(row.node_id) ?? 0) + 1);
    }
    for (const id of (one.dependent_decisions as DependentDecisionsSummary).nodes) {
      if (memberIds.has(id)) continue;
      const distance = distances.get(id) ?? Number.MAX_SAFE_INTEGER;
      const prev = dependentHolders.get(id);
      const count = counts.get(id) ?? prev?.count ?? nodeDecisions(graph, findNode(graph, id)).length;
      if (!prev || distance < prev.distance) dependentHolders.set(id, { count, distance });
    }
    for (const row of one.decisions as BlastRadiusDecision[]) {
      // A member's own decisions are "focus"; otherwise keep the smallest distance.
      const asFocus = memberIds.has(row.node_id) ? { ...row, via: "focus" as const, distance: 0 } : row;
      const prev = decisions.get(row.id);
      if (!prev || asFocus.distance < prev.distance) decisions.set(row.id, asFocus);
    }
  }
  return {
    change,
    members: members.map((m) => ({
      id: m.id,
      type: m.type,
      state: m.state,
      ...(m.next ? { revision_state: m.next.state } : {}),
    })),
    new_nodes: members.filter((m) => !m.shipped_at).map((m) => m.id),
    revised: members.filter((m) => m.shipped_at).map((m) => ({ id: m.id, dependents: directDependents(graph, m.id) })),
    affected: [...affected.values()].sort(
      (a, b) => a.distance - b.distance || a.id.localeCompare(b.id)
    ),
    capabilities_at_risk: [...capabilities].sort(),
    affected_files: [...files.values()]
      .map((g) => ({
        owner_id: g.owner_id,
        owner_type: g.owner_type,
        via: VIA_ORDER.filter((v) => g.via.has(v)),
        files: [...g.files].sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.owner_id.localeCompare(b.owner_id)),
    tests: [...tests].sort((a, b) => a.localeCompare(b)),
    decisions: [...decisions.values()].sort(
      (a, b) => a.distance - b.distance || a.node_id.localeCompare(b.node_id)
    ),
    dependent_decisions: {
      count: [...dependentHolders.values()].reduce((sum, h) => sum + h.count, 0),
      nodes: [...dependentHolders.entries()]
        .sort((a, b) => a[1].distance - b[1].distance || a[0].localeCompare(b[0]))
        .map(([id]) => id),
    },
  };
}
