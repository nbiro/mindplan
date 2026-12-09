/**
 * Record a decision — owned by i-record-decision: record_decision with supersession (SPEC §3.8).
 */

import {
  DECISION_ID_PATTERN,
  activeChange,
  isInactiveNode,
  isPipelineNodeType,
  type DecisionRecord,
  type MindPlanGraph,
  type MindPlanNode,
} from "../../foundations/f-domain-model/types.js";
import {
  entityDir,
  loadGraph,
  oneLineValue,
  validateChangeInput,
} from "../../foundations/f-territory-store/store.js";
import { appendDecisionFile, decisionsDir, rewriteDecisionFile } from "../../foundations/f-territory-store/decisions-store.js";
import { revisionDecisionsDir } from "../../foundations/f-territory-store/revisions.js";
import { resolveRevisionChange, revisionFor } from "../../foundations/f-revision-model/index.js";
import { repoRelative } from "../../foundations/f-source-index/root-scope.js";
import { blocked, findNode, isRevisionOf } from "../../foundations/f-compiler-rules/rules.js";
import { changeStartDay } from "../../foundations/f-compiler-rules/decisions.js";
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

/** Where a decision of a node sits: an open revision's folder (`revision`), or beside the live file (`null`). */
type Holder = { revision: string | null; record: DecisionRecord };

/** The record `id` that `node` itself holds, with where it sits; null when the node holds none. */
function holderOf(node: MindPlanNode, id: string): Holder | null {
  for (const rev of node.open_revisions ?? []) {
    const record = rev.decisions?.find((d) => d.id === id);
    if (record) return { revision: rev.change, record };
  }
  const live = node.decisions?.find((d) => d.id === id);
  return live ? { revision: null, record: live } : null;
}

/**
 * Why a record beside a node's live file is no longer open work, or null while it may be rewritten.
 * It is open work on a Foundation, Interaction, or Interface before its first ship, and elsewhere
 * (a shipped node, a Capability) while the change it is tagged with still has a member, an open
 * revision of it or an unshipped node carrying it, and the record is dated since that change
 * started (a reused change id does not reopen an earlier change's records).
 */
function closedReason(graph: MindPlanGraph, node: MindPlanNode, record: DecisionRecord): string | null {
  if (isPipelineNodeType(node.type) && !node.shipped_at) return null;
  const change = record.change;
  if (!change) return "it carries no change id";
  if (!graph.nodes.some((n) => isRevisionOf(n, change))) {
    return `change "${change}" has no open revision or unshipped node left`;
  }
  const since = changeStartDay(graph, change);
  if (since && record.date && record.date < since) return `it was recorded before change "${change}" started`;
  return null;
}

/**
 * Write one decision record as its own file: `decisions/<id>.md` inside the picked revision
 * folder, else beside the node's live file. A shipped record is never rewritten: changing it means
 * recording a new one that supersedes it; the old one's status becomes superseded. While the change
 * that recorded it is open work (it sits in an open revision, or beside live with `closedReason`
 * null), a call with its `id` on the same node rewrites it whole, where it sits.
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
  const picked = pickRevision(node, args.change);

  const nodes = [...new Set((args.nodes ?? []).map((n) => n.trim()).filter(Boolean))];
  for (const id of nodes) {
    const listed = graph.nodes.find((n) => n.id === id);
    if (!listed) throw blocked(`nodes names "${id}", which does not exist in mindplan territory.`);
    if (listed.type === "Bug") {
      throw blocked(`nodes names "${id}", a Bug; list the nodes the decision shapes, not the Bug.`);
    }
  }

  let id: string;
  // The record a call with a taken id rewrites: this node's own, while it is open work.
  let rewrites: Holder | null = null;
  if (args.id !== undefined) {
    if (!DECISION_ID_PATTERN.test(args.id)) {
      throw blocked(`decision id "${args.id}" must be "d-" followed by a slug, e.g. d-capacity-on-booking.`);
    }
    if (decisionIds(graph).has(args.id)) {
      const found = findDecision(graph, args.id);
      const own = found?.node.id === node.id ? holderOf(node, args.id) : null;
      if (!own) {
        throw blocked(
          `decision id "${args.id}" is already used ` +
            (found ? `by "${found.node.id}"` : "(a recorded decision still names it in supersedes)") +
            `. Pick another id, or omit id.`
        );
      }
      if (own.revision === null) {
        const closed = closedReason(graph, node, own.record);
        if (closed) {
          throw blocked(
            `decision "${args.id}" of "${node.id}" is no longer open work (${closed}), so it is not rewritten. ` +
              `Record a new decision with supersedes: "${args.id}" (and another id, or none).`
          );
        }
      } else if (args.change && args.change !== own.revision) {
        throw blocked(
          `decision "${args.id}" is recorded in revision "${own.revision}" of "${node.id}". ` +
            `Pass change: "${own.revision}", or none, to rewrite it.`
        );
      }
      rewrites = own;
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
    // A rewrite may keep the supersedes its record already carries.
    if (by && !(rewrites !== null && by === id)) {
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

  // A rewrite lands where its record sits and keeps the record's change id when the call gives none.
  const revision = rewrites ? rewrites.revision : picked;
  const change = args.change || revision || rewrites?.record.change || activeChange(node);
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
  const file = rewrites ? rewriteDecisionFile(dir, record) : appendDecisionFile(dir, record);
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
    ...(rewrites ? { rewritten: true } : {}),
    changed_files: changedFiles([rel]),
    ...mutationTail(after, node.id),
  };
}
