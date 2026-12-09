/**
 * Revise a shipped node — owned by i-revise-node: `open_next` (SPEC §4.5). Reopening a shipped node
 * is refused first with the advice to add a node or refactor, the node's dependents counts, and its
 * change log; a retry with `force: true` and a `why` opens the revision. A revision that linking
 * opened (edges only) gains its `why` the same way.
 */

import * as fs from "fs";
import * as path from "path";
import { loadGraph, validateChangeInput } from "../../foundations/f-territory-store/store.js";
import { openRevision, revisionFilePath, revisionRelativeFilePath, validateWhy, writeRevision } from "../../foundations/f-territory-store/revisions.js";
import { readLog } from "../../foundations/f-territory-store/log.js";
import { isInactiveNode, type MindPlanNode } from "../../foundations/f-domain-model/types.js";
import { revisionFor } from "../../foundations/f-revision-model/index.js";
import { blastRadiusDependents, blocked, dependentsOf, findNode, validateOpenNext } from "../../foundations/f-compiler-rules/rules.js";
import { shapeReport } from "../../foundations/f-compiler-rules/shape.js";
import { changedFiles, gateWrite, refreshPersistedMap } from "../../foundations/f-plan-writes/writes.js";
import { recordReopenRefused, reopenRefusalSeen } from "../../foundations/f-orientation-ledger/ledger.js";

/** `N node(s) depend on it, D directly`: the active nodes in `nodeId`'s reach, and those with an edge to it. */
function dependentsPhrase(nodeId: string): string {
  const graph = loadGraph();
  const reach = blastRadiusDependents(graph, nodeId).affected.filter(({ node }) => !isInactiveNode(node)).length;
  const direct = dependentsOf(graph, nodeId).filter((node) => !isInactiveNode(node)).length;
  return `${reach} node(s) depend on it, ${direct} directly`;
}

/** A node's change log as refusal lines, newest first, or the line saying there is none. */
function historyLines(node: { id: string; type: string }): string {
  const log = readLog(node as never);
  return log.length
    ? log.map((e) => `- ${e.date.slice(0, 10)} ${e.change} (${e.kind}): ${e.why}`).join("\n")
    : "- none recorded yet";
}

/** The `Blocked: Reopen` text (SPEC §4.5). */
function reopenRefusal(node: { id: string; type: string }, change: string): string {
  return (
    `Blocked: Reopen: "${node.id}" is shipped and ${dependentsPhrase(node.id)}. Before you reopen it:\n` +
    `1. Can this be additive? A new node that depends_on "${node.id}" leaves it closed.\n` +
    `2. If it keeps being reopened for new features, refactor it first: split out the part that changes, or invert the dependency ` +
    `(get_spec({ topic: "refactoring" })).\n` +
    `Recent changes to "${node.id}":\n${historyLines(node)}\n` +
    `If it must change, call open_next again with force: true and why: open_next({ node_id: "${node.id}", change: "${change}", force: true, why: "<one sentence>" }).`
  );
}

/** The `Blocked: Reopen` text for several nodes of one change: the advice once, each node's dependents and history. */
function batchReopenRefusal(nodes: { id: string; type: string }[], change: string): string {
  const ids = nodes.map((n) => `"${n.id}"`).join(", ");
  const each = nodes
    .map((n) => `"${n.id}" (${dependentsPhrase(n.id)}). Recent changes:\n${historyLines(n)}`)
    .join("\n");
  return (
    `Blocked: Reopen: ${nodes.length} shipped nodes (${ids}). Before you reopen them:\n` +
    `1. Can this be additive? A new node that depends_on one of them leaves it closed.\n` +
    `2. If one keeps being reopened for new features, refactor it first: split out the part that changes, or invert the dependency ` +
    `(get_spec({ topic: "refactoring" })).\n` +
    `${each}\n` +
    `If they must change, call open_next again with the same node_ids, force: true, and one why: ` +
    `open_next({ node_ids: [${ids}], change: "${change}", force: true, why: "<one sentence>" }).`
  );
}

/** Most nodes one open_next may reopen. */
export const OPEN_NEXT_BATCH_MAX = 20;

type OpenNextArgs = {
  node_id?: string;
  node_ids?: string[];
  change?: string;
  change_ref?: string;
  title?: string;
  description?: string;
  force?: boolean;
  why?: string;
};

/** Writes the revision of `node` under `change` (or records the why on one linking opened); returns its files. */
function openOne(node: MindPlanNode, change: string, why: string, args: OpenNextArgs): string[] {
  const existing = revisionFor(node, change);
  if (existing) {
    // A revision linking opened takes edges only until it has a why (SPEC §4.5).
    return writeRevision(node, change, {
      scalars: {
        why,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.change_ref !== undefined ? { change_ref: args.change_ref } : {}),
      },
    }).changed_files;
  }
  return openRevision(node, change, {
    change_ref: args.change_ref,
    title: args.title,
    description: args.description,
    why,
  }).changed_files;
}

export function openNext(args: OpenNextArgs): Record<string, unknown> {
  if (args.node_ids !== undefined) return openNextBatch(args);
  const node_id = args.node_id;
  if (!node_id) throw blocked("open_next needs node_id, or node_ids for several nodes of one change.");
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
  const changed = openOne(node, change, why, args);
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

/** What a node's revision of `change` was on disk before a batch wrote it, so a failed batch can put it back. */
type RevisionSnapshot = { file: string; rel: string; text: Buffer | null; createdDirs: string[] };

function snapshotRevision(node: MindPlanNode, change: string): RevisionSnapshot {
  const file = revisionFilePath(node, change);
  const text = fs.existsSync(file) ? fs.readFileSync(file) : null;
  // The folders a new revision would create: revisions/<change>/, and revisions/ itself when missing.
  const createdDirs: string[] = [];
  for (let dir = path.dirname(file), i = 0; i < 2 && !fs.existsSync(dir); dir = path.dirname(dir), i++) createdDirs.push(dir);
  return { file, rel: revisionRelativeFilePath(node, change), text, createdDirs };
}

/** Puts every snapshot back (newest first); returns the repo paths it could not restore. */
function restoreRevisions(snapshots: RevisionSnapshot[]): string[] {
  const left: string[] = [];
  for (const snap of [...snapshots].reverse()) {
    try {
      if (snap.text !== null) {
        fs.writeFileSync(snap.file, snap.text);
      } else if (snap.createdDirs.length > 0) {
        fs.rmSync(snap.createdDirs[snap.createdDirs.length - 1], { recursive: true, force: true });
      } else {
        fs.rmSync(snap.file, { force: true });
      }
    } catch {
      left.push(snap.rel);
    }
  }
  return left;
}

/**
 * `open_next({ node_ids, change })`: several shipped nodes of one change, all or none. Every node is
 * validated before anything is refused or written. The refusal lists each node's dependents and
 * history once; `force` opens them only when every one of them was in a refusal this session received.
 */
function openNextBatch(args: OpenNextArgs): Record<string, unknown> {
  const ids = [...new Set(args.node_ids ?? [])];
  if (args.node_id !== undefined) throw blocked("open_next takes node_id or node_ids, not both.");
  if (ids.length === 0) throw blocked("node_ids lists the shipped nodes to reopen; pass at least one.");
  if (ids.length > OPEN_NEXT_BATCH_MAX) {
    throw blocked(`open_next reopens at most ${OPEN_NEXT_BATCH_MAX} nodes per call; got ${ids.length}. Split the list.`);
  }
  if (args.title !== undefined || args.description !== undefined) {
    throw blocked("title and description belong to one node: with node_ids, set them later with patch_node_territory({ node_id, change, ... }).");
  }
  const change = args.change || undefined;
  if (!change) {
    throw blocked(`open_next needs change: the change id (a slug) these revisions belong to. Retry with open_next({ node_ids, change }).`);
  }
  validateChangeInput(args);
  gateWrite(null, ids, "open_next");
  const graph = loadGraph();
  const nodes = ids.map((id) => findNode(graph, id));
  for (const node of nodes) validateOpenNext(node, change);
  if (!args.force || ids.some((id) => !reopenRefusalSeen(id, change))) {
    for (const id of ids) recordReopenRefused(id, change);
    throw new Error(batchReopenRefusal(nodes, change));
  }
  const why = validateWhy(args.why);
  const before = nodes.map((node) => snapshotRevision(node, change));
  const changed: string[] = [];
  for (const node of nodes) {
    try {
      changed.push(...openOne(node, change, why, args));
    } catch (err) {
      const left = restoreRevisions(before);
      const message = (err instanceof Error ? err.message : String(err)).replace(/^Blocked:\s*/, "");
      throw blocked(
        `open_next opened none of ${ids.map((id) => `"${id}"`).join(", ")}: opening "${node.id}" failed (${message}). ` +
          (left.length === 0
            ? "Every revision this call wrote was removed, so the graph is as it was."
            : `Restoring failed for ${left.map((f) => `"${f}"`).join(", ")}; check those files by hand.`)
      );
    }
  }
  refreshPersistedMap();
  const after = loadGraph();
  return {
    node_ids: ids,
    change,
    state: "draft",
    opened: ids.map((id) => ({ node_id: id, shape: shapeReport(findNode(after, id), change) })),
    changed_files: changedFiles(changed),
  };
}
