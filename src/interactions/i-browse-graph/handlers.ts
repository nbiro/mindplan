/**
 * Browse the graph — owned by i-browse-graph: get_mindplan_graph (SPEC §9.3), and the Capability
 * rows.
 */

import {
  activeChange,
  BUG_STATES,
  EDGE_TYPES,
  EXECUTION_STATES,
  isInactiveNode,
  CAPABILITY_STATES,
  PRODUCTION_STATES,
  type MindPlanGraph,
  type MindPlanNode,
  type NodeState,
  type NodeType,
} from "../../foundations/f-domain-model/types.js";
import { loadGraph } from "../../foundations/f-territory-store/store.js";
import { findNode } from "../../foundations/f-compiler-rules/rules.js";
import { areaMembers } from "../../foundations/f-graph-search/search.js";
import { nodeDecisions, supersessionIndex } from "../../foundations/f-graph-search/decisions.js";

/** Default and maximum node count per `get_mindplan_graph` page. */
export const GRAPH_PAGE_DEFAULT = 200;

export const GRAPH_PAGE_MAX = 500;

/** Every node state a `state` filter may name: the build pipeline's, production's, Capabilities', and Bugs'. */
export const GRAPH_NODE_STATES = [
  ...new Set<NodeState>([...EXECUTION_STATES, ...PRODUCTION_STATES, ...CAPABILITY_STATES, ...BUG_STATES]),
] as [NodeState, ...NodeState[]];

/** The node record fields `fields` may name: every key of a `MindPlanNode`. */
export const GRAPH_NODE_FIELDS = [
  "id",
  "type",
  "title",
  "description",
  "state",
  "created_at",
  "updated_at",
  "shipped_at",
  "severity",
  "belongs_to",
  "depends_on",
  "exposes",
  "leads_to",
  "mounts",
  "affects",
  "implements",
  "tests",
  "aliases",
  "attributed",
  "role",
  "next",
  "open_revisions",
  "rules",
  "change",
  "change_ref",
  "decisions",
] as const satisfies readonly (keyof MindPlanNode)[];

// Fails to compile when MindPlanNode gains a key the list does not name.
const _allFieldsListed: Exclude<keyof MindPlanNode, (typeof GRAPH_NODE_FIELDS)[number]> extends never ? true : never =
  true;
void _allFieldsListed;

export type GraphNodeField = (typeof GRAPH_NODE_FIELDS)[number];

export type GraphQuery = {
  offset?: number;
  limit?: number;
  state?: NodeState | NodeState[];
  type?: NodeType | NodeType[];
  change?: string;
  fields?: string[];
  /** true (default): every edge from the page; false: none; an array: only those edge types. */
  edges?: boolean | string[];
  /** With `decisions` in `fields`: also superseded decisions. */
  include_superseded?: boolean;
};

export type GraphPage = Omit<MindPlanGraph, "nodes" | "edges"> & {
  nodes: Partial<MindPlanNode>[];
  /** Absent with `edges: false`. */
  edges?: MindPlanGraph["edges"];
  /** Absent with `edges: false`. */
  total_edges?: number;
  total_nodes: number;
  offset: number;
  limit: number;
  /** Present only when nodes remain after this page. */
  next_offset?: number;
};

/**
 * Whether the node belongs to `change` as the change tools read it: it holds an open revision of
 * it, or its active change (`activeChange`: a legacy next's, else a pre-ship node's) is it.
 */
function inChange(node: MindPlanNode, change: string): boolean {
  return activeChange(node) === change || (node.open_revisions ?? []).some((r) => r.change === change);
}

/** The node as a page returns it: `open_revisions` lean (`{ change, state, live_changed? }`, no deltas or bodies). */
function pageNode(node: MindPlanNode): MindPlanNode {
  if (!node.open_revisions) return node;
  const lean = node.open_revisions.map((r) => ({
    change: r.change,
    state: r.state,
    ...(r.live_changed.length ? { live_changed: r.live_changed } : {}),
  }));
  return { ...node, open_revisions: lean as unknown as MindPlanNode["open_revisions"] };
}

/** Projected fields whose value an open revision changes: the live value alone would hide it. */
const REVISED_FIELDS = new Set(["title", "description", "next"]);

/**
 * One node projected to `keep`. A node with several open revisions has no `next` view, so a
 * projection naming `title`, `description`, or `next` also carries its lean `open_revisions`:
 * the live values plus which revisions are open, never silently nothing.
 */
function projectNode(node: MindPlanNode, keep: Set<string>): Partial<MindPlanNode> {
  const page = pageNode(node);
  const withRevisions =
    (node.open_revisions?.length ?? 0) > 1 && [...keep].some((f) => REVISED_FIELDS.has(f));
  return Object.fromEntries(
    Object.entries(page).filter(([key]) => keep.has(key) || (withRevisions && key === "open_revisions"))
  ) as Partial<MindPlanNode>;
}

/** Unknown names fail before any node is read, listing the valid ones. */
function projectionFields(fields: string[]): Set<string> {
  for (const name of fields) {
    if (!(GRAPH_NODE_FIELDS as readonly string[]).includes(name)) {
      throw new Error(
        `Blocked: get_mindplan_graph fields: unknown field "${name}". Valid fields: ${GRAPH_NODE_FIELDS.join(", ")}.`
      );
    }
  }
  return new Set(["id", ...fields]);
}

/**
 * The edge types an `edges` array keeps; null for `true`, `false`, or omitted (the caller drops every
 * edge on `false`). Unknown names fail before any node is read, listing the valid ones.
 */
function edgeSelection(edges: boolean | string[] | undefined): Set<string> | null {
  if (!Array.isArray(edges)) return null;
  for (const name of edges) {
    if (!(EDGE_TYPES as readonly string[]).includes(name)) {
      throw new Error(
        `Blocked: get_mindplan_graph edges: unknown edge type "${name}". Valid edge types: ${EDGE_TYPES.join(", ")}.`
      );
    }
  }
  return new Set(edges);
}

const asList = <T>(value: T | T[] | undefined): T[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value : [value];

/**
 * One page of the graph: nodes filtered (`state`, `type`, `change`: AND across filters, OR inside
 * one array), sorted by id, and sliced by offset/limit, plus every edge whose source is in the
 * page, so a walk over all pages sees each node and each edge exactly once. Totals describe the
 * filtered set. `fields` keeps only the named fields (and `id`) on each node. `edges: false` drops
 * `edges` and `total_edges`; an array of edge types keeps only those (and counts only those). The
 * default page keeps one result under a host's size limit; with no filter a graph that fits returns
 * the whole graph plus the totals.
 */
export function getMindPlanGraph(args: GraphQuery = {}): GraphPage {
  const keep = args.fields ? projectionFields(args.fields) : null;
  const edgeTypes = edgeSelection(args.edges);
  const omitEdges = args.edges === false;
  const states = asList(args.state);
  const types = asList(args.type);
  const graph = loadGraph();
  const offset = Math.max(0, Math.floor(args.offset ?? 0));
  const limit = Math.min(GRAPH_PAGE_MAX, Math.max(1, Math.floor(args.limit ?? GRAPH_PAGE_DEFAULT)));
  const filtered = graph.nodes.filter(
    (n) =>
      (!states || states.includes(n.state)) &&
      (!types || types.includes(n.type)) &&
      (args.change === undefined || inChange(n, args.change))
  );
  const unfiltered = filtered.length === graph.nodes.length;
  const sorted = filtered.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const slice = sorted.slice(offset, offset + limit);
  let nodes: Partial<MindPlanNode>[] = keep ? slice.map((n) => projectNode(n, keep)) : slice.map(pageNode);
  if (keep?.has("decisions")) {
    // Decisions with their computed status (superseded ones only on request).
    const index = supersessionIndex(graph);
    nodes = nodes.map((n, i) => ({
      ...n,
      decisions: nodeDecisions(graph, slice[i], { include_superseded: args.include_superseded }, index) as never,
    }));
  }
  let edges: GraphPage["edges"];
  let totalEdges: number | undefined;
  if (!omitEdges) {
    const typed = edgeTypes ? graph.edges.filter((e) => edgeTypes.has(e.type)) : graph.edges;
    const inPage = new Set(slice.map((n) => n.id));
    const inSet = new Set(sorted.map((n) => n.id));
    edges = typed.filter((e) => inPage.has(e.source));
    totalEdges = unfiltered ? typed.length : typed.filter((e) => inSet.has(e.source)).length;
  }
  // Key order matches the reply before `edges` existed.
  const page: GraphPage = {
    version: graph.version,
    nodes,
    ...(edges ? { edges } : {}),
    total_nodes: sorted.length,
    ...(totalEdges !== undefined ? { total_edges: totalEdges } : {}),
    offset,
    limit,
  };
  if (offset + nodes.length < sorted.length) page.next_offset = offset + nodes.length;
  return page;
}


