/**
 * Record a decision — owned by i-record-decision: record_decision with supersession (SPEC §3.8).
 */

import {
  DECISION_ID_PATTERN,
  activeChange,
  isInactiveNode,
  type DecisionRecord,
  type MindPlanNode,
} from "../../foundations/f-domain-model/types.js";
import {
  entityDir,
  loadGraph,
  oneLineValue,
  validateChangeInput,
} from "../../foundations/f-territory-store/store.js";
import { appendDecisionFile, decisionsDir } from "../../foundations/f-territory-store/decisions-store.js";
import { revisionDecisionsDir } from "../../foundations/f-territory-store/revisions.js";
import { resolveRevisionChange, revisionFor } from "../../foundations/f-revision-model/index.js";
import { repoRelative } from "../../foundations/f-source-index/root-scope.js";
import { blocked, findNode } from "../../foundations/f-compiler-rules/rules.js";
import {
  decisionIds,
  findDecision,
  generateDecisionId,
  listDecisions,
  supersessionIndex,
} from "../../foundations/f-graph-search/decisions.js";
import { changedFiles, gateWrite, mutationTail } from "../../foundations/f-plan-writes/writes.js";

/**
 * The revision a decision lands in: the open revision of `change` when the node has one, else
 * the one `resolveRevisionChange` picks (the only open revision; Blocked when several are open and
 * `change` is omitted), else none (the node folder's live `decisions/`). A `change` the node has
 * no revision of only tags the decision.
 */
function pickRevision(node: MindPlanNode, change: string | undefined): string | null {
  if (change && !revisionFor(node, change)) return null;
  return resolveRevisionChange(node, change || undefined);
}

/**
 * Write one decision record as its own file: `decisions/<id>.md` inside the picked revision
 * folder, else beside the node's live file. Records are never rewritten: changing a decision
 * means recording a new one that supersedes it; the old one's status becomes superseded.
 * `nodes` lists every node the one decision shapes (it is written once, on `node_id`). Never
 * resets readiness and does not rewrite the map.
 */
export function recordDecision(args: {
  node_id: string;
  decision: string;
  alternatives: string[];
  why: string;
  consequences?: string;
  supersedes?: string;
  change?: string;
  id?: string;
  nodes?: string[];
}): Record<string, unknown> {
  gateWrite(null, [args.node_id], "record_decision");
  const graph = loadGraph();
  const node = findNode(graph, args.node_id);
  if (node.type === "Bug") {
    const targets = node.affects ?? [];
    throw blocked(
      `"${node.id}" is a Bug; record the decision on the node the fix shapes` +
        (targets.length ? ` (it affects ${targets.map((t) => `"${t}"`).join(", ")}).` : ".")
    );
  }
  if (isInactiveNode(node)) {
    throw blocked(`"${node.id}" is ${node.state}; decisions cannot be recorded on a retired node.`);
  }
  // Decision fields are single lines.
  const decision = oneLineValue(args.decision ?? "");
  if (!decision) throw blocked("record_decision needs decision: one sentence saying what was chosen.");
  const why = oneLineValue(args.why ?? "");
  if (!why) throw blocked("record_decision needs why: the constraint or trade-off that decided it.");
  const alternatives = (args.alternatives ?? []).map((a) => oneLineValue(a ?? "")).filter(Boolean);
  if (alternatives.length === 0) {
    throw blocked("record_decision needs at least one alternative: what else was considered, one line each.");
  }
  const consequences = oneLineValue(args.consequences ?? "");
  validateChangeInput({ change: args.change });
  const revision = pickRevision(node, args.change);
  const change = args.change || revision || activeChange(node);

  const nodes = [...new Set((args.nodes ?? []).map((n) => n.trim()).filter(Boolean))];
  for (const id of nodes) {
    const listed = graph.nodes.find((n) => n.id === id);
    if (!listed) throw blocked(`nodes names "${id}", which does not exist in mindplan territory.`);
    if (listed.type === "Bug") {
      throw blocked(`nodes names "${id}", a Bug; list the nodes the decision shapes, not the Bug.`);
    }
  }

  let id: string;
  if (args.id !== undefined) {
    if (!DECISION_ID_PATTERN.test(args.id)) {
      throw blocked(`decision id "${args.id}" must be "d-" followed by a slug, e.g. d-capacity-on-booking.`);
    }
    if (decisionIds(graph).has(args.id)) {
      const holder = findDecision(graph, args.id);
      throw blocked(
        `decision id "${args.id}" is already used ` +
          (holder ? `by "${holder.node.id}"` : "(a recorded decision still names it in supersedes)") +
          `. Pick another id, or omit id.`
      );
    }
    id = args.id;
  } else {
    id = generateDecisionId(graph, decision);
  }

  let superseded: { id: string; node_id: string } | undefined;
  if (args.supersedes !== undefined && args.supersedes !== "") {
    const target = findDecision(graph, args.supersedes);
    if (!target) throw blocked(`supersedes names "${args.supersedes}", which is not a recorded decision.`);
    const by = supersessionIndex(graph).get(args.supersedes);
    if (by) {
      throw blocked(
        `"${args.supersedes}" is already superseded by "${by}". Supersede "${by}" instead if it no longer holds.`
      );
    }
    // A decision supersedes one on the same node, or on a node it lists in `nodes`.
    if (target.node.id !== node.id && !nodes.includes(target.node.id)) {
      throw blocked(
        `"${args.supersedes}" is held by "${target.node.id}". A decision supersedes one on the same node; ` +
          `to replace "${target.node.id}"'s, record it there or list "${target.node.id}" in nodes.`
      );
    }
    superseded = { id: args.supersedes, node_id: target.node.id };
  }

  const record: DecisionRecord = {
    id,
    decision,
    alternatives,
    why,
    ...(consequences ? { consequences } : {}),
    ...(superseded ? { supersedes: superseded.id } : {}),
    ...(change ? { change } : {}),
    date: new Date().toISOString().slice(0, 10),
    ...(nodes.length ? { nodes } : {}),
  };
  // The record carries its change id; the node's change label is left alone. A label groups live
  // work, and a change that only records decisions never opens a revision, so nothing would clear it.
  const dir = revision ? revisionDecisionsDir(node, revision) : decisionsDir(entityDir(node));
  const file = appendDecisionFile(dir, record);
  const slot: "revision" | "current" = revision ? "revision" : "current";
  const rel = repoRelative(file);
  const after = loadGraph();
  const entry = listDecisions(after, { node_id: node.id, include_superseded: true }).find(
    (d) => d.id === id
  );
  return {
    node_id: node.id,
    id: (entry ?? record).id,
    slot,
    revision,
    decision: entry ?? record,
    ...(superseded ? { supersedes: superseded } : {}),
    changed_files: changedFiles([rel]),
    ...mutationTail(after, node.id),
  };
}
