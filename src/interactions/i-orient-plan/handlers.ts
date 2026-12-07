/**
 * Orient on the plan — owned by i-orient-plan: orient_for_work (SPEC §9.3). With no argument the
 * Capability rows; with `query` ranked rows (a clear winner comes back as a node reply); with
 * `node_id` a node reply that holds only that node; with `node_ids` several nodes lean; with
 * `change` the change's members. Nothing is inherited: a node's rules and decisions are its own.
 * Every form that returns a node's rules records them as delivered (the orientation gate).
 */

import {
  isInactiveNode,
  isPipelineNodeType,
  type MindPlanGraph,
  type MindPlanNode,
  type NodeType,
} from "../../foundations/f-domain-model/types.js";
import {
  loadGraph,
  projectRoot,
  readMarkdown,
  readSectionFromBody,
  splitContext,
  territoryBodyReader,
  withoutOwnedSections,
} from "../../foundations/f-territory-store/store.js";
import { loadRevision } from "../../foundations/f-territory-store/revisions.js";
import { readLog } from "../../foundations/f-territory-store/log.js";
import { revisionFor, withRevision } from "../../foundations/f-revision-model/index.js";
import { expandClaims } from "../../foundations/f-source-index/claims.js";
import { applyDelta } from "../../foundations/f-revision-model/index.js";
import { blocked, findNode, isRevisionOf } from "../../foundations/f-compiler-rules/rules.js";
import { areaMembers, searchNodes } from "../../foundations/f-graph-search/search.js";
import { shapeReport } from "../../foundations/f-compiler-rules/shape.js";
import { nodeDecisions, supersessionIndex } from "../../foundations/f-graph-search/decisions.js";
import { revisionSummaries } from "../../foundations/f-plan-views/views.js";
import { recordNodeRulesSent } from "../../foundations/f-orientation-ledger/ledger.js";
import { projectRulesPush } from "../../foundations/f-plan-writes/writes.js";
import * as fs from "fs";
import * as path from "path";

/** Most nodes one `node_ids` call reads. */
export const MAX_ORIENT_NODES = 50;

/** Default and maximum ranked rows of a query. */
export const ORIENT_SUMMARY_LIMIT = 8;
export const MAX_ORIENT_LIMIT = 20;

/** A ranked row's description is cut to this many characters. */
export const ROW_DESCRIPTION_CHARS = 70;

const RETIRED = new Set(["cancelled", "deprecated", "resolved", "wontfix"]);

/** How many top-level rules a rules text holds (bullets, or one when it has none). */
function ruleCount(text: string | undefined): number {
  if (!text?.trim()) return 0;
  const bullets = text.split(/\r?\n/).filter((l) => /^[-*] /.test(l)).length;
  return bullets || 1;
}

/** Active nodes with a depends_on, exposes, or mounts edge to `id`. */
function dependentCount(graph: MindPlanGraph, id: string): number {
  const sources = new Set(
    graph.edges
      .filter((e) => e.target === id && (e.type === "depends_on" || e.type === "exposes" || e.type === "mounts"))
      .map((e) => e.source)
  );
  return [...sources].filter((s) => {
    const n = graph.nodes.find((x) => x.id === s);
    return n !== undefined && !RETIRED.has(n.state);
  }).length;
}

function fileExists(rel: string, root: string): boolean {
  const abs = path.join(root, ...rel.split("/"));
  return fs.existsSync(abs) && fs.statSync(abs).isFile();
}

/** Every node of a reply: their own rules delivered to this session. */
function delivered(nodes: MindPlanNode[]): void {
  recordNodeRulesSent(nodes.filter((n) => n.rules).map((n) => ({ id: n.id, rules: n.rules })));
}

const EDGE_FIELDS = ["belongs_to", "depends_on", "exposes", "leads_to", "mounts", "affects"] as const;

/**
 * The node reply (SPEC §9.3): that node only. With `change`, its revision of that change (body,
 * title, description, claims, edges, tests from the revision). `section` returns one `##` section
 * of the body.
 */
export function nodeReply(
  graph: MindPlanGraph,
  input: MindPlanNode,
  opts: { change?: string; section?: string; include_superseded?: boolean } = {}
): Record<string, unknown> {
  const root = projectRoot();
  let node = input;
  let body: string;
  if (opts.change !== undefined && input.shipped_at) {
    if (!revisionFor(input, opts.change)) {
      throw blocked(`"${input.id}" has no open revision of change "${opts.change}".`);
    }
    node = withRevision(input, opts.change);
    body = loadRevision(input, opts.change).body;
  } else {
    if (opts.change !== undefined && !isRevisionOf(input, opts.change)) {
      throw blocked(`"${input.id}" is not a member of change "${opts.change}".`);
    }
    body = withoutOwnedSections(splitContext(readMarkdown(input, "current"))?.body ?? "");
  }
  body = body.replace(/\r\n/g, "\n");
  if (opts.section !== undefined) body = readSectionFromBody(body, opts.section);

  const next = node.next && opts.change !== undefined ? node.next : undefined;
  const record: Record<string, unknown> = {
    id: node.id,
    type: node.type,
    state: next ? next.state : node.state,
    title: next ? next.title : node.title,
    description: next ? next.description : node.description,
  };
  const role = next ? next.role ?? node.role : node.role;
  if (role) record.role = role;
  const change = next ? next.change : node.change;
  if (change) record.change = change;
  if (next) record.live_state = node.state;

  const claims = next ? next.implements ?? [] : node.implements ?? [];
  const links: Record<string, unknown>[] = [];
  for (const edge of EDGE_FIELDS) {
    const targets = (next && edge !== "affects" ? (next[edge] as string[] | undefined) : node[edge]) ?? [];
    for (const id of targets) {
      const t = graph.nodes.find((n) => n.id === id);
      if (!t) continue;
      links.push({ edge, id, type: t.type, title: t.title, state: t.state, rules: ruleCount(t.rules) });
    }
  }
  const decisions = nodeDecisions(graph, input, { include_superseded: opts.include_superseded }, supersessionIndex(graph))
    .map((d) => ({
      id: d.id,
      decision: d.decision,
      why: d.why,
      alternatives: d.alternatives,
      ...(d.change ? { change: d.change } : {}),
      ...(d.date ? { date: d.date } : {}),
      ...(d.status !== "active" ? { status: d.status, superseded_by: d.superseded_by } : {}),
    }));
  const shape = shapeReport(input, opts.change);
  const log = isPipelineNodeType(node.type) && input.shipped_at ? readLog(input) : [];
  return {
    node: record,
    body,
    ...(opts.section !== undefined ? { section: opts.section } : {}),
    rules: input.rules ?? "",
    files: expandClaims(claims, root).map((p) => ({ path: p, exists: fileExists(p, root) })),
    tests: next && input.open_revisions ? applyDelta(input.tests, revisionFor(input, opts.change!)!.tests) : node.tests ?? [],
    decisions,
    links,
    dependents: dependentCount(graph, input.id),
    revisions: revisionSummaries(input),
    ...(shape ? { shape: { sections: shape.sections.map((s) => ({ heading: s.heading, status: s.status })), ...(shape.role ? { role: shape.role } : {}) } } : {}),
    ...(log.length ? { log } : {}),
  };
}

type Ranked = Awaited<ReturnType<typeof searchNodes>>;

/** Whether the top match is clearly the one meant: its exact id, the only match, or twice the next score. */
function clearWinner(matches: Ranked, query: string): boolean {
  if (matches.length === 0) return false;
  if (matches[0].id === query.trim().toLowerCase() || matches.length === 1) return true;
  return matches[0].score >= 2 * matches[1].score;
}

function orientRow(match: Ranked[number]): Record<string, unknown> {
  const description =
    match.description.length > ROW_DESCRIPTION_CHARS
      ? `${match.description.slice(0, ROW_DESCRIPTION_CHARS - 1).trimEnd()}…`
      : match.description;
  return { id: match.id, type: match.type, state: match.state, title: match.title, description };
}

/** One `##` section of a node's live body (rules and checklist left out), or null when it has none. */
function sectionOrNull(node: MindPlanNode, heading: string): string | null {
  const body = withoutOwnedSections(splitContext(readMarkdown(node, "current"))?.body ?? "").replace(/\r\n/g, "\n");
  try {
    return readSectionFromBody(body, heading);
  } catch {
    return null;
  }
}

/**
 * `node_ids`: each node lean (with its description), its own rules delivered. `rulesOnly` returns only
 * id and rules. `section` adds that `##` section of each node's live body, null where a node has none.
 */
function orientForNodes(
  graph: MindPlanGraph,
  ids: string[],
  opts: { rulesOnly: boolean; section?: string }
): Record<string, unknown> {
  if (ids.length === 0 || ids.length > MAX_ORIENT_NODES) {
    throw blocked(`orient_for_work node_ids takes 1 to ${MAX_ORIENT_NODES} ids.`);
  }
  if (opts.rulesOnly && opts.section !== undefined) {
    throw blocked('orient_for_work takes sections: ["rules"] or section with node_ids, not both.');
  }
  const nodes = [...new Set(ids)].map((id) => findNode(graph, id));
  const section = opts.section;
  delivered(nodes);
  return {
    node_ids: nodes.map((n) => n.id),
    ...(section !== undefined ? { section } : {}),
    nodes: nodes.map((n) =>
      opts.rulesOnly
        ? { id: n.id, rules: n.rules ?? "" }
        : {
            id: n.id,
            type: n.type,
            state: n.state,
            title: n.title,
            description: n.description,
            rules: n.rules ?? "",
            decisions: nodeDecisions(graph, n).length,
            ...(section !== undefined ? { section: sectionOrNull(n, section) } : {}),
          }
    ),
  };
}

/** `change`: the members (with revision state and live_changed) and each member's own rules. */
function orientForChange(graph: MindPlanGraph, change: string): Record<string, unknown> {
  const members = graph.nodes.filter((n) => isRevisionOf(n, change));
  if (members.length === 0) {
    throw blocked(`change "${change}" has no members: no open revision of it and no unshipped node carrying it.`);
  }
  delivered(members);
  return {
    change,
    members: members.map((m) => {
      const rev = revisionFor(m, change);
      return {
        id: m.id,
        type: m.type,
        state: m.state,
        ...(rev ? { revision_state: rev.state } : {}),
        ...(rev?.live_changed.length ? { live_changed: rev.live_changed } : {}),
      };
    }),
    rules: members.filter((m) => m.rules).map((m) => ({ node_id: m.id, rules: m.rules })),
  };
}

export async function orientForWork(args: {
  query?: string;
  node_id?: string;
  node_ids?: string[];
  change?: string;
  type?: NodeType;
  area?: string;
  limit?: number;
  section?: string;
  sections?: string[];
  include_superseded?: boolean;
}): Promise<Record<string, unknown>> {
  const q = (args.query ?? "").trim();
  if (args.sections !== undefined && args.sections.some((s) => s !== "rules")) {
    throw blocked('orient_for_work sections takes only "rules" (with node_ids).');
  }
  const graph = loadGraph();
  let reply: Record<string, unknown>;
  if (args.node_ids !== undefined) {
    if (q || args.node_id || args.change !== undefined) {
      throw blocked('orient_for_work takes "node_ids" alone: drop "query", "node_id", and "change".');
    }
    reply = orientForNodes(graph, args.node_ids, { rulesOnly: args.sections?.includes("rules") ?? false, section: args.section });
  } else if (args.node_id) {
    if (q) throw blocked('orient_for_work takes "query" or "node_id", not both.');
    const node = findNode(graph, args.node_id);
    reply = nodeReply(graph, node, { change: args.change, section: args.section, include_superseded: args.include_superseded });
    delivered([node]);
  } else if (args.change !== undefined) {
    if (q) throw blocked('orient_for_work takes "change" alone (every member) or with "node_id": drop "query".');
    reply = orientForChange(graph, args.change);
  } else if (q) {
    if (args.area !== undefined && findNode(graph, args.area).type !== "Capability") {
      throw blocked(`area must be a Capability id; "${args.area}" is not one (orient_for_work() lists them).`);
    }
    const limit = Math.min(Math.max(args.limit ?? ORIENT_SUMMARY_LIMIT, 1), MAX_ORIENT_LIMIT);
    const ranked = await searchNodes(graph, q, {
      type: args.type,
      area: args.area,
      limit: limit + 1,
      root: projectRoot(),
      readBody: territoryBodyReader(),
    });
    const rows = ranked.slice(0, limit).map(orientRow);
    if (clearWinner(ranked, q)) {
      const node = findNode(graph, ranked[0].id);
      reply = { query: q, matches: rows, auto_focus: true, ...nodeReply(graph, node, { include_superseded: args.include_superseded }) };
      delivered([node]);
    } else {
      reply = {
        query: q,
        matches: rows,
        next: rows.length ? 'orient_for_work({ node_id: "<row id>" })' : "No match: refine the query, or create_node.",
      };
    }
  } else {
    reply = { capabilities: listAreas() };
  }
  return { ...reply, ...projectRulesPush() };
}

// ---------------------------------------------------------------------------
// The Capability table (orient_for_work with no argument)
// ---------------------------------------------------------------------------

/** A Capability row's description is cut to this many characters (the full one comes with orient). */
export const AREA_DESCRIPTION_CHARS = 60;

export const AREA_COLUMNS = ["id", "title", "description", "interactions", "interfaces", "foundations", "open_bugs"] as const;

/**
 * Every Capability as one compact row: `{ columns, rows, count }`, a row being `[id, title,
 * description (60 characters), interactions, interfaces, foundations, open_bugs]` over the Capability's
 * live members (`areaMembers`): its active Interactions, the Interfaces exposing them, the
 * Foundations they depend on, and the open Bugs affecting any of those. Rows sort by id.
 */
export function listAreas(): Record<string, unknown> {
  const graph = loadGraph();
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const capabilities = graph.nodes
    .filter((n) => n.type === "Capability" && !isInactiveNode(n))
    .sort((a, b) => a.id.localeCompare(b.id));
  const rows = capabilities.map((j) => {
    const members = [...areaMembers(graph, j.id)]
      .map((id) => byId.get(id))
      .filter((n): n is MindPlanNode => n !== undefined && !isInactiveNode(n));
    const count = (type: NodeType) => members.filter((n) => n.type === type).length;
    const memberIds = new Set(members.map((n) => n.id));
    const openBugs = graph.nodes.filter(
      (n) => n.type === "Bug" && !isInactiveNode(n) && (n.affects ?? []).some((id) => memberIds.has(id))
    ).length;
    const title = j.title;
    const full = j.description;
    const description =
      full.length > AREA_DESCRIPTION_CHARS ? `${full.slice(0, AREA_DESCRIPTION_CHARS - 1).trimEnd()}…` : full;
    return [j.id, title, description, count("Interaction"), count("Interface"), count("Foundation"), openBugs];
  });
  return { columns: AREA_COLUMNS, rows, count: rows.length };
}
