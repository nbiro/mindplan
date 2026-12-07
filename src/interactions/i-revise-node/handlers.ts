/**
 * Revise a shipped node — owned by i-revise-node: `open_next` (SPEC §4.5). Reopening a shipped node
 * is refused first with the advice to add a node or refactor, the node's dependents count, and its
 * change log; a retry with `force: true` and a `why` opens the revision. A revision that linking
 * opened (edges only) gains its `why` the same way.
 */

import { loadGraph, validateChangeInput } from "../../foundations/f-territory-store/store.js";
import { openRevision, validateWhy, writeRevision } from "../../foundations/f-territory-store/revisions.js";
import { readLog } from "../../foundations/f-territory-store/log.js";
import { isInactiveNode } from "../../foundations/f-domain-model/types.js";
import { revisionFor } from "../../foundations/f-revision-model/index.js";
import { blastRadiusDependents, blocked, findNode, validateOpenNext } from "../../foundations/f-compiler-rules/rules.js";
import { shapeReport } from "../../foundations/f-compiler-rules/shape.js";
import { changedFiles, gateWrite, refreshPersistedMap } from "../../foundations/f-plan-writes/writes.js";
import { recordReopenRefused, reopenRefusalSeen } from "../../foundations/f-orientation-ledger/ledger.js";

/** How many nodes depend on `nodeId`, directly or transitively (active ones). */
function dependentCount(nodeId: string): number {
  return blastRadiusDependents(loadGraph(), nodeId).affected.filter(({ node }) => !isInactiveNode(node)).length;
}

/** The `Blocked: Reopen` text (SPEC §4.5). */
function reopenRefusal(node: { id: string; type: string }, change: string): string {
  const log = readLog(node as never);
  const history = log.length
    ? log.map((e) => `- ${e.date.slice(0, 10)} ${e.change} (${e.kind}): ${e.why}`).join("\n")
    : "- none recorded yet";
  return (
    `Blocked: Reopen: "${node.id}" is shipped and ${dependentCount(node.id)} node(s) depend on it. Before you reopen it:\n` +
    `1. Can this be additive? A new node that depends_on "${node.id}" leaves it closed.\n` +
    `2. If it keeps being reopened for new features, refactor it first: split out the part that changes, or invert the dependency ` +
    `(get_spec({ topic: "refactoring" })).\n` +
    `Recent changes to "${node.id}":\n${history}\n` +
    `If it must change, call open_next again with force: true and why: open_next({ node_id: "${node.id}", change: "${change}", force: true, why: "<one sentence>" }).`
  );
}

export function openNext(args: {
  node_id: string;
  change?: string;
  change_ref?: string;
  title?: string;
  description?: string;
  force?: boolean;
  why?: string;
}): Record<string, unknown> {
  const { node_id } = args;
  const change = args.change || undefined;
  if (!change) {
    throw blocked(`open_next needs change: the change id (a slug) this revision belongs to. Retry with open_next({ node_id: "${node_id}", change }).`);
  }
  validateChangeInput(args);
  gateWrite(null, [node_id], "open_next");
  const graph = loadGraph();
  const node = findNode(graph, node_id);
  validateOpenNext(node, change);
  if (!args.force || !reopenRefusalSeen(node_id, change)) {
    recordReopenRefused(node_id, change);
    throw new Error(reopenRefusal(node, change));
  }
  const why = validateWhy(args.why);
  const existing = revisionFor(node, change);
  let changed: string[];
  if (existing) {
    // A revision linking opened takes edges only until it has a why (SPEC §4.5).
    changed = writeRevision(node, change, {
      scalars: {
        why,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.change_ref !== undefined ? { change_ref: args.change_ref } : {}),
      },
    }).changed_files;
  } else {
    changed = openRevision(node, change, {
      change_ref: args.change_ref,
      title: args.title,
      description: args.description,
      why,
    }).changed_files;
  }
  refreshPersistedMap();
  const after = findNode(loadGraph(), node_id);
  return {
    node_id,
    change,
    state: "draft",
    shape: shapeReport(after, change),
    changed_files: changedFiles(changed),
  };
}
