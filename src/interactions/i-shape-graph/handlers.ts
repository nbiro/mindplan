/**
 * Shape the graph — owned by i-shape-graph: `create_node` (with the new node's outgoing edges) and
 * `link_nodes` (adds and removes, one or a batch, all or none). SPEC §9.4. An edge on a shipped node
 * goes through a revision of a change; linking opens a draft revision of that change when the node
 * has none (SPEC §4.5 Opened by linking). An edge to a node that has not shipped is live.
 */

import {
  EDGE_TYPES,
  REVISION_EDGE_TYPES,
  initialStateForType,
  isFoundationRole,
  isPipelineNodeType,
  type EdgeType,
  type FoundationRole,
  type MindPlanGraph,
  type MindPlanNode,
  type NodeType,
  type RevisionEdgeType,
} from "../../foundations/f-domain-model/types.js";
import {
  demoteReadySlot,
  ensureDirectories,
  entityRelativePath,
  loadGraph,
  loadProjectConfig,
  nodeExists,
  normalizeAliases,
  patchFrontmatterEdges,
  scaffoldEntity,
  validateChangeInput,
  writeAliasesFrontmatter,
  writeChangeFrontmatter,
} from "../../foundations/f-territory-store/store.js";
import { openRevision, writeRevisionDelta } from "../../foundations/f-territory-store/revisions.js";
import {
  assertAcyclicDependsOn,
  blocked,
  findNode,
  recomputeCapabilityStates,
  recomputeStability,
  validateLink,
} from "../../foundations/f-compiler-rules/rules.js";
import { shapeReport } from "../../foundations/f-compiler-rules/shape.js";
import { applyDelta, emptyDelta, graphUnder, resolveRevisionChange, revisionFor } from "../../foundations/f-revision-model/index.js";
import {
  changedFiles,
  gateWrite,
  mutationTail,
  readinessResult,
  refreshPersistedMap,
  revisionReadinessResult,
  syncNodes,
  territoryPath,
} from "../../foundations/f-plan-writes/writes.js";

/** One edge of a `link_nodes` call. */
export type LinkEdge = { source_id: string; target_id: string; edge_type: EdgeType; remove?: boolean };

/** Most edges one `link_nodes` call takes. */
export const MAX_BATCH_EDGES = 100;

const ROLE_TAG: Record<FoundationRole, string> = {
  assembler: "Assembler",
  infra: "Infra",
  "design-system": "Design system",
  adapter: "Adapter",
};

/** Where an edge lands: a node's live file, or its revision of a change (opened when missing). */
type Route = { kind: "live" } | { kind: "revision"; change: string; open: boolean };

function routeFor(source: MindPlanNode, type: EdgeType, change: string | undefined): Route {
  if (type === "affects" || !isPipelineNodeType(source.type) || !source.shipped_at) return { kind: "live" };
  if (change) return { kind: "revision", change, open: !revisionFor(source, change) };
  const picked = resolveRevisionChange(source);
  if (picked) return { kind: "revision", change: picked, open: false };
  throw blocked(
    `"${source.id}" is shipped: an edge on it goes through a revision. Pass change (the change id this edge belongs to); ` +
      `link_nodes opens a draft revision of that change for it.`
  );
}

/** The source's current list of `type` as the route sees it (live, or live with the revision applied). */
function currentList(source: MindPlanNode, type: EdgeType, route: Route): string[] {
  const live = ((source as unknown as Record<string, string[] | undefined>)[type] ?? []) as string[];
  if (route.kind === "live") return live;
  const rev = revisionFor(source, route.change);
  return applyDelta(live, rev?.edges[type as RevisionEdgeType]);
}

/**
 * Checks one edge against `sim` as a single call would, then applies it to `sim` so the next edge is
 * checked against the graph this one leaves. Throws the call's Blocked.
 */
function simulateEdge(sim: MindPlanGraph, edge: LinkEdge, change: string | undefined): Route {
  const source = findNode(sim, edge.source_id);
  const target = findNode(sim, edge.target_id);
  const type = edge.edge_type;
  if (!(EDGE_TYPES as readonly string[]).includes(type)) throw blocked(`unknown edge type "${type}".`);
  const route = routeFor(source, type, change);
  const list = currentList(source, type, route);
  if (edge.remove) {
    if (!list.includes(target.id)) throw blocked(`edge ${source.id} -${type}-> ${target.id} does not exist; nothing to remove.`);
  } else {
    validateLink(source, target, type);
    if (list.includes(target.id)) throw blocked(`edge ${source.id} -${type}-> ${target.id} already exists.`);
    if (type === "depends_on") {
      assertAcyclicDependsOn(route.kind === "revision" ? graphUnder(sim, route.change) : sim, source.id, target.id);
    }
  }
  // Apply in memory.
  if (route.kind === "live") {
    const live = source as unknown as Record<string, string[] | undefined>;
    live[type] = edge.remove ? (live[type] ?? []).filter((id) => id !== target.id) : [...(live[type] ?? []), target.id];
    sim.edges = edge.remove
      ? sim.edges.filter((e) => !(e.source === source.id && e.target === target.id && e.type === type))
      : [...sim.edges, { source: source.id, target: target.id, type }];
  } else {
    let rev = revisionFor(source, route.change);
    if (!rev) {
      rev = {
        change: route.change,
        state: "draft",
        opened_at: "",
        updated_at: "",
        title: source.title,
        description: source.description,
        edges: {},
        implements: emptyDelta(),
        tests: emptyDelta(),
        base: { scalars: {}, sections: {} },
        live_changed: [],
      };
      source.open_revisions = [...(source.open_revisions ?? []), rev];
    }
    const t = type as RevisionEdgeType;
    const d = rev.edges[t] ?? emptyDelta();
    rev.edges[t] = edge.remove
      ? { add: d.add.filter((id) => id !== target.id), remove: [...d.remove, target.id] }
      : { add: [...d.add, target.id], remove: d.remove.filter((id) => id !== target.id) };
  }
  return route;
}

/** Writes one validated edge. Returns the files written and what happened to the slot. */
function writeEdge(edge: LinkEdge, change: string | undefined): { files: string[]; opened?: string; reset?: unknown } {
  const graph = loadGraph();
  const source = findNode(graph, edge.source_id);
  const type = edge.edge_type;
  const route = routeFor(source, type, change);
  if (route.kind === "live") {
    const list = currentList(source, type, route);
    const next = edge.remove ? list.filter((id) => id !== edge.target_id) : [...list, edge.target_id];
    patchFrontmatterEdges(source, { [type]: next }, new Date().toISOString(), "current");
    const readiness = readinessResult(source, "current", demoteReadySlot(source, "current"));
    return { files: [territoryPath(source), ...readiness.files], ...(readiness.reset ? { reset: readiness.reset } : {}) };
  }
  const t = type as RevisionEdgeType;
  if (route.open && !edge.remove) {
    const opened = openRevision(source, route.change, { edgeAdds: [{ type: t, target: edge.target_id }] });
    return { files: opened.changed_files, opened: route.change };
  }
  let files: string[] = [];
  let opened: string | undefined;
  if (route.open) {
    files = openRevision(source, route.change, {}).changed_files;
    opened = route.change;
  }
  const readiness = revisionReadinessResult(source, route.change);
  const rev = revisionFor(source, route.change)!;
  const d = rev.edges[t] ?? emptyDelta();
  const delta = edge.remove
    ? { add: d.add.filter((id) => id !== edge.target_id), remove: [...d.remove, edge.target_id] }
    : { add: [...d.add, edge.target_id], remove: d.remove.filter((id) => id !== edge.target_id) };
  files.push(...writeRevisionDelta(source, route.change, t, delta).changed_files, ...readiness.files);
  return { files, ...(opened ? { opened } : {}), ...(readiness.reset ? { reset: readiness.reset } : {}) };
}

/** Said once when linking opens a revision, so the edges-only refusal of a later text write is no surprise (SPEC §4.5). */
const OPENED_BY_LINKING_NOTE =
  "Opened by linking: takes edges only. If the change touched the node's files and kept its behavior, record it with " +
  "patch_node_territory({ node_id, confirm: { change, note } }). To change its text or claims, reopen it with open_next({ node_id, change }).";

/** Writes a validated set of edges, then recomputes states and the map. */
function writeEdges(edges: LinkEdge[], change: string | undefined): Record<string, unknown> {
  const files: string[] = [];
  const opened = new Set<string>();
  const resets: unknown[] = [];
  for (const e of edges) {
    const w = writeEdge(e, change);
    files.push(...w.files);
    if (w.opened) opened.add(`${e.source_id}@${w.opened}`);
    if (w.reset) resets.push({ node_id: e.source_id, ...(w.reset as object) });
  }
  const graph = loadGraph();
  const changedCapabilities = recomputeCapabilityStates(graph);
  const changedStability = recomputeStability(graph);
  files.push(...syncNodes([...changedCapabilities, ...changedStability]));
  refreshPersistedMap();
  return {
    ...(opened.size ? { opened_revision: [...opened], opened_revision_note: OPENED_BY_LINKING_NOTE } : {}),
    ...(resets.length ? { readiness_reset: resets } : {}),
    ...(changedCapabilities.length ? { capabilities_recomputed: changedCapabilities.map((j) => ({ id: j.id, state: j.state })) } : {}),
    changed_files: changedFiles(files),
  };
}

export function linkNodes(args: {
  source_id?: string;
  target_id?: string;
  edge_type?: EdgeType;
  remove?: boolean;
  edges?: LinkEdge[];
  change?: string;
}): Record<string, unknown> {
  let edges: LinkEdge[];
  if (args.edges !== undefined) {
    if (args.source_id !== undefined || args.target_id !== undefined || args.edge_type !== undefined) {
      throw blocked("link_nodes takes either edges or source_id, target_id, and edge_type, not both.");
    }
    if (args.edges.length === 0 || args.edges.length > MAX_BATCH_EDGES) {
      throw blocked(`edges takes 1 to ${MAX_BATCH_EDGES} edges.`);
    }
    edges = args.edges;
  } else {
    if (args.source_id === undefined || args.target_id === undefined || args.edge_type === undefined) {
      throw blocked("link_nodes requires source_id, target_id, and edge_type (or edges for several).");
    }
    edges = [{ source_id: args.source_id, target_id: args.target_id, edge_type: args.edge_type, remove: args.remove }];
  }
  if (args.change !== undefined) validateChangeInput({ change: args.change });
  const graph = loadGraph();
  // All or none: every edge is checked against the graph the earlier ones leave.
  const sim = structuredClone(graph);
  edges.forEach((e, i) => {
    try {
      simulateEdge(sim, e, args.change || undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(edges.length > 1 ? `${message} (edge ${i + 1} of ${edges.length}; nothing was written)` : message);
    }
  });
  gateWrite(graph, edges.map((e) => e.source_id), "link_nodes");
  const result = writeEdges(edges, args.change || undefined);
  const sources = [...new Set(edges.map((e) => e.source_id))];
  return sources.length === 1
    ? { node_id: sources[0], ...result, ...mutationTail(loadGraph(), sources[0]) }
    : { node_ids: sources, ...result };
}

export function createNode(args: {
  id: string;
  type: NodeType;
  title: string;
  description: string;
  role?: FoundationRole;
  change?: string;
  change_ref?: string;
  aliases?: string[];
  edges?: { edge_type: EdgeType; target_id: string }[];
}): Record<string, unknown> {
  const { id, type, title, description } = args;
  loadProjectConfig();
  if (args.aliases !== undefined) normalizeAliases(id, args.aliases);
  if (nodeExists(id)) throw blocked(`node "${id}" already exists.`);
  let role: FoundationRole | undefined;
  let desc = description;
  if (type === "Foundation") {
    if (!args.role || !isFoundationRole(args.role)) throw blocked(`create_node Foundation requires role: assembler | infra | design-system | adapter.`);
    role = args.role;
  } else if (args.role !== undefined) {
    throw blocked(`role is only valid when creating a Foundation (got ${type}).`);
  }
  if ((args.change !== undefined || args.change_ref !== undefined) && !isPipelineNodeType(type)) {
    throw blocked(`change applies to Foundations, Interactions, and Interfaces (got ${type}).`);
  }
  validateChangeInput(args);
  const now = new Date().toISOString();
  const node: MindPlanNode = {
    id,
    type,
    title,
    description: desc,
    state: initialStateForType(type),
    created_at: now,
    updated_at: now,
    ...(role ? { role } : {}),
  };
  // The edges are checked before anything is written (SPEC §5.2 Rule 8): all or none.
  const edges = (args.edges ?? []).map((e) => ({ source_id: id, target_id: e.target_id, edge_type: e.edge_type }));
  if (edges.length > MAX_BATCH_EDGES) throw blocked(`edges takes at most ${MAX_BATCH_EDGES} edges.`);
  if (edges.length > 0) {
    const sim = structuredClone(loadGraph());
    sim.nodes.push({ ...node });
    edges.forEach((e, i) => {
      try {
        simulateEdge(sim, e, undefined);
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)} (edge ${i + 1} of ${edges.length}; nothing was written)`);
      }
    });
  }
  ensureDirectories();
  scaffoldEntity(node, { title, description: desc });
  writeChangeFrontmatter(node, { change: args.change, change_ref: args.change_ref });
  if (args.aliases?.length) writeAliasesFrontmatter(node, args.aliases);
  const files = [territoryPath(node)];
  if (edges.length > 0) {
    const byType = new Map<EdgeType, string[]>();
    for (const e of edges) byType.set(e.edge_type, [...(byType.get(e.edge_type) ?? []), e.target_id]);
    patchFrontmatterEdges(node, Object.fromEntries(byType), now, "current");
    const graph = loadGraph();
    files.push(...syncNodes([...recomputeCapabilityStates(graph), ...recomputeStability(graph)]));
  }
  refreshPersistedMap();
  const graph = loadGraph();
  const created = graph.nodes.find((n) => n.id === id) ?? node;
  const shape = shapeReport(created);
  return {
    node_id: id,
    folder: entityRelativePath(node),
    ...(shape ? { shape } : {}),
    changed_files: changedFiles(files),
    ...mutationTail(graph, id),
  };
}

/** Edge types a revision may hold (for the tool schema). */
export const LINKABLE_TYPES = EDGE_TYPES;
export const REVISION_TYPES = REVISION_EDGE_TYPES;
