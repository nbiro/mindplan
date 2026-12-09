/**
 * Edit a node's territory — owned by i-edit-territory: `patch_node_territory` (SPEC §9.4): body,
 * section, replace, checklist items, title, description, role, change ids, aliases, the node's
 * rules, a wording fix in place on a shipped node (`reason: "text"`), and the per-change
 * confirmation that a change touched a node's files and left its behavior as it was (SPEC §3.7).
 */

import {
  isFoundationRole,
  isInactiveNode,
  isPipelineNodeType,
  isProductionState,
  type FoundationRole,
  type MindPlanGraph,
  type MindPlanNode,
} from "../../foundations/f-domain-model/types.js";
import {
  hasNodeDecisionsHeading,
  hasNodeRulesHeading,
  loadGraph,
  normalizeAliases,
  normalizeHeadingName,
  patchNodeTerritory as patchNodeTerritoryStore,
  replaceEachInBody,
  replaceSectionInBody,
  toggleCheckboxesInBody,
  validateChangeInput,
  writeAliasesFrontmatter,
  writeNodeRules,
  type CheckboxToggle,
  type ReplaceSpec,
  type TerritorySlot,
} from "../../foundations/f-territory-store/store.js";
import { appendChecklistItems, type NewChecklistItem } from "../../foundations/f-territory-store/checklist.js";
import {
  loadRevision,
  resetStaleRevisions,
  revisionRelativeFilePath,
  writeRevision,
  type RevisionScalarsPatch,
} from "../../foundations/f-territory-store/revisions.js";
import { writeLogEntry } from "../../foundations/f-territory-store/log.js";
import { openChanges, resolveRevisionChange, revisionFor } from "../../foundations/f-revision-model/index.js";
import { assertPipelineTerritoryScalarsEditable, blocked, findNode } from "../../foundations/f-compiler-rules/rules.js";
import { shapeReport } from "../../foundations/f-compiler-rules/shape.js";
import { ruleCheckProblems } from "../../foundations/f-graph-search/rule-checks.js";
import {
  assertRevisionTakesText,
  changedFiles,
  gateWrite,
  mutationTail,
  readinessFields,
  readinessResult,
  recordRulesWritten,
  refreshPersistedMap,
  revisionReadinessReset,
  territoryPath,
} from "../../foundations/f-plan-writes/writes.js";

type PatchTerritoryArgs = {
  node_id?: string;
  node_ids?: string[];
  title?: string;
  description?: string;
  role?: FoundationRole;
  body?: string;
  toggle_checkboxes?: CheckboxToggle[];
  add_checklist_items?: NewChecklistItem[];
  section?: string;
  text?: string;
  replace?: ReplaceSpec | ReplaceSpec[];
  change?: string;
  change_ref?: string;
  aliases?: string[];
  rules?: string;
  reason?: string;
  confirm?: { change: string; note: string };
};

/** The one reason patch_node_territory takes: a wording-only edit. */
export const TEXT_REASON = "text";

/** Fields that write a slot's text or contract (everything but aliases, rules, change ids, confirm). */
const TEXT_KEYS = ["title", "description", "role", "body", "section", "replace", "add_checklist_items", "toggle_checkboxes"] as const;

function hasAny(args: PatchTerritoryArgs, keys: readonly string[]): boolean {
  return keys.some((k) => {
    const v = (args as Record<string, unknown>)[k];
    return v !== undefined && !(Array.isArray(v) && v.length === 0);
  });
}

/** Blocked unless a wording fix left the body's `##` headings as they were. */
function assertWordingOnly(node: MindPlanNode, before: string, after: string): void {
  const was = bodyStructure(before).headings;
  const is = bodyStructure(after).headings;
  if (was.length === is.length && was.every((h, i) => h === is[i])) return;
  throw blocked(
    `reason "text" writes wording only, and this edit adds, removes, or renames a ## heading of "${node.id}". ` +
      `Nothing was written. A behavior change needs open_next({ node_id: "${node.id}", change }).`
  );
}


/** `confirm` (SPEC §3.7): the change touched these shipped nodes' files and left their behavior as it was. */
function confirmNodes(args: PatchTerritoryArgs): Record<string, unknown> {
  const { change, note } = args.confirm!;
  validateChangeInput({ change });
  if (!change) throw blocked("confirm needs change: the change id whose edits it covers.");
  if (!note?.trim()) throw blocked("confirm needs note: one line saying why the node's behavior did not change.");
  const ids = [...new Set([...(args.node_ids ?? []), ...(args.node_id ? [args.node_id] : [])])];
  if (ids.length === 0) throw blocked("confirm needs node_id or node_ids.");
  if (hasAny(args, [...TEXT_KEYS, "aliases", "rules", "reason", "change_ref"])) {
    throw blocked("confirm records a log entry only; send other edits in a separate call.");
  }
  const graph = loadGraph();
  const nodes = ids.map((id) => findNode(graph, id));
  for (const n of nodes) {
    if (!isPipelineNodeType(n.type) || !n.shipped_at || isInactiveNode(n)) {
      throw blocked(`"${n.id}" is not a shipped Foundation, Interaction, or Interface; only shipped nodes are confirmed.`);
    }
  }
  gateWrite(graph, ids, "patch_node_territory");
  const files: string[] = [];
  for (const n of nodes) files.push(...writeLogEntry(n, { change, kind: "touched", why: note }));
  return { node_ids: ids, confirmed: { change, note: note.trim() }, changed_files: changedFiles(files) };
}

/**
 * What a body or replace write reports when it leaves the slot without sections the node's type
 * requires: `body` replaces the scaffold headings too, `replace` can remove one, and the shape gate
 * would otherwise say so only at ready.
 */
function missingSections(node: MindPlanNode, change: string | undefined): Record<string, unknown> {
  const report = shapeReport(node, change);
  const headings = report?.sections.filter((s) => s.status === "missing").map((s) => s.heading) ?? [];
  if (!report || headings.length === 0) return {};
  return {
    missing_sections: headings,
    missing_sections_note: `${/^[AEIOU]/.test(node.type) ? "An" : "A"} ${node.type} needs ${headings.length === 1 ? "this section" : "these sections"} before ${report.gates.join(" and ")}.`,
  };
}

/**
 * Runs a text write; when a `replace` entry was not found in the body and its text is in the node's
 * rules, the Blocked says where that text lives. Rules are not part of a body or a revision, so a
 * replace never sees them.
 */
function withRulesHint<T>(node: MindPlanNode, replace: ReplaceSpec | ReplaceSpec[] | undefined, write: () => T): T {
  try {
    return write();
  } catch (err) {
    const rules = (node.rules ?? "").replace(/\r\n/g, "\n");
    const specs = replace === undefined ? [] : Array.isArray(replace) ? replace : [replace];
    const inRules = specs.some((s) => rules.includes(s.find.replace(/\r\n/g, "\n")));
    if (!(err instanceof Error) || !inRules || !err.message.includes("text not found in territory body")) throw err;
    throw new Error(
      `${err.message} That text is in the rules of "${node.id}", which replace does not edit: ` +
        `rewrite them with patch_node_territory({ node_id: "${node.id}", rules }).`
    );
  }
}

export function patchNodeTerritory(args: PatchTerritoryArgs): Record<string, unknown> {
  if (args.confirm) return confirmNodes(args);
  if (!args.node_id || args.node_ids?.length) throw blocked("patch_node_territory takes node_id (node_ids only with confirm).");
  const graph = loadGraph();
  gateWrite(graph, [args.node_id], "patch_node_territory");
  if (args.reason !== undefined && args.reason !== TEXT_REASON) {
    throw blocked(`patch_node_territory reason must be "${TEXT_REASON}" (a wording fix); any other edit takes no reason.`);
  }
  const node = findNode(graph, args.node_id);
  const files: string[] = [];
  const extra: Record<string, unknown> = {};

  // Rules and aliases are live-only and never need a revision.
  if (args.rules !== undefined) {
    const problems = ruleCheckProblems(args.rules);
    if (problems.length > 0) throw blocked(`rules of "${node.id}": invalid check line(s), nothing written. ${problems.join("; ")}.`);
  }
  if (args.aliases !== undefined) {
    normalizeAliases(node.id, args.aliases);
    if (isInactiveNode(node)) throw blocked(`"${node.id}" is ${node.state}; aliases cannot be set on a retired or closed node.`);
  }

  const shipped = isPipelineNodeType(node.type) && isProductionState(node.state);
  // On a shipped node a change id only picks the revision a text write lands in: beside rules or
  // aliases alone it names nothing to write, and those go to live.
  const liveOnly = shipped && (args.rules !== undefined || args.aliases !== undefined);
  const textWrite = hasAny(args, TEXT_KEYS) || args.change_ref !== undefined || (args.change !== undefined && !liveOnly);
  let result: Record<string, unknown> = {};
  if (textWrite) {
    if (args.reason === TEXT_REASON && shipped) {
      if (hasAny(args, ["role", "add_checklist_items", "toggle_checkboxes"]) || args.change !== undefined || args.change_ref !== undefined) {
        throw blocked(`reason "text" on shipped "${node.id}" writes wording only: title, description, body, section, and replace.`);
      }
      result = writeNodeTerritory(graph, { ...args, change: undefined, change_ref: undefined }, true);
      // A write to live is a live change for the node's open revisions (SPEC §4.5).
      const reset = resetStaleRevisions(findNode(loadGraph(), node.id));
      files.push(...reset.changed_files);
      if (reset.reset.length) extra.reset = reset.reset;
      extra.reason = TEXT_REASON;
    } else if (shipped) {
      const change = targetRevision(node, args.change, undefined);
      if (change === null) {
        throw blocked(
          `"${node.id}" is shipped with no open revision. A behavior change needs open_next({ node_id: "${node.id}", change }); ` +
            `a wording fix takes reason: "text"; a change that left its behavior as it was takes confirm.`
        );
      }
      assertRevisionTakesText(node, change, "patch_node_territory");
      result = withRulesHint(node, args.replace, () => patchRevisionTerritory(graph, args, change));
    } else {
      result = withRulesHint(node, args.replace, () => writeNodeTerritory(graph, args));
    }
    files.push(...((result.changed_files as string[]) ?? []));
  }
  if (args.rules !== undefined) {
    const written = writeNodeRules(findNode(loadGraph(), node.id), args.rules);
    files.push(...written.paths);
    const after = findNode(loadGraph(), node.id);
    recordRulesWritten(after);
    extra.rules = after.rules ?? "";
  }
  if (args.aliases !== undefined) {
    const written = writeAliasesFrontmatter(findNode(loadGraph(), node.id), args.aliases);
    files.push(...written.paths);
    extra.aliases = written.aliases;
  }
  if (!textWrite && args.rules === undefined && args.aliases === undefined) {
    throw blocked(
      "patch_node_territory needs at least one of title, description, role, body, section, replace, add_checklist_items, toggle_checkboxes, change, change_ref, aliases, rules, or confirm."
    );
  }
  refreshPersistedMap();
  // A wording fix on a shipped node cannot change headings; extra.reason marks that path.
  if ((args.body !== undefined || args.replace !== undefined) && extra.reason !== TEXT_REASON) {
    Object.assign(extra, missingSections(findNode(loadGraph(), node.id), result.change as string | undefined));
  }
  return {
    ...result,
    node_id: node.id,
    ...extra,
    changed_files: changedFiles(files),
    ...mutationTail(loadGraph(), node.id),
  };
}

/** A body's `## ` headings and checklist items, in order: what a wording-only edit must leave as it was. */
function bodyStructure(body: string): { headings: string[]; items: string[] } {
  const headings: string[] = [];
  const items: string[] = [];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^##\s/.test(line)) headings.push(line.trim());
    else if (/^\s*[-*+]\s+\[[ xX]\]/.test(line)) items.push(line.trim());
  }
  return { headings, items };
}

/**
 * The open revision a write on `node` targets, or null for the live slot: null when
 * the node has no open revision or `slot` is "current". `change` names the revision (Blocked when
 * the node has none of it: a revision's change is its folder name, so it is never patched); omitted,
 * the node's only open revision (several open: Blocked, naming them).
 */
function targetRevision(node: MindPlanNode, change: string | undefined, slot: TerritorySlot | undefined): string | null {
  if (!node.open_revisions?.length || slot === "current") return null;
  if (change !== undefined && !revisionFor(node, change)) {
    const open = openChanges(node).map((c) => `"${c}"`).join(", ");
    throw blocked(
      `"${node.id}" has no open revision of change "${change}"; open revisions: ${open}. ` +
        "A revision's change is its folder name: it cannot be patched (discard the revision and open_next under the other change)."
    );
  }
  return resolveRevisionChange(node, change);
}

function assertNoOwnedHeading(text: string, what: string): void {
  if (hasNodeRulesHeading(text)) {
    throw blocked(`${what} contains a "## Rules" heading. Node rules are written only by patch_node_territory({ rules }); remove the section.`);
  }
  if (hasNodeDecisionsHeading(text)) {
    throw blocked(`${what} contains a "## Decisions" heading. Decisions are written only by record_decision; remove the section.`);
  }
}

/**
 * patch_node_territory on an open revision of a shipped node: body, section, replace, and
 * checkboxes edit the revision file's body; title, description, role, and change_ref its scalars.
 * Every check runs before the first write. A contract write (anything but change_ref and checkbox
 * toggles) to a ready revision sends it back to draft.
 */
function patchRevisionTerritory(graph: MindPlanGraph, args: PatchTerritoryArgs, change: string): Record<string, unknown> {
  const node = findNode(graph, args.node_id!);
  const { title, description, role, body, toggle_checkboxes } = args;
  if ((args.section === undefined) !== (args.text === undefined)) {
    throw blocked('patch_node_territory section needs both section ("## Heading") and text.');
  }
  if (body !== undefined && (args.section !== undefined || args.replace !== undefined)) {
    throw blocked("patch_node_territory body replaces the whole body; do not combine it with section or replace.");
  }
  if (args.change_ref !== undefined) validateChangeInput({ change_ref: args.change_ref });
  if (role !== undefined) {
    if (node.type !== "Foundation") throw blocked(`role only applies to Foundations; "${node.id}" is a ${node.type}.`);
    if (!isFoundationRole(role)) throw blocked(`invalid Foundation role "${role}".`);
  }
  const file = loadRevision(node, change);

  const patched: string[] = [];
  let text = file.body;
  let toggled: string[] | undefined;
  if (body !== undefined) {
    assertNoOwnedHeading(body, "body");
    text = body.replace(/\r\n/g, "\n");
    patched.push("body");
  }
  if (args.section !== undefined) {
    const name = normalizeHeadingName(args.section).toLowerCase();
    if (name === "rules") throw blocked('"## Rules" is written with rules, not as a section.');
    if (name === "decisions") throw blocked('"## Decisions" is written only by record_decision; it cannot be patched as a section.');
    assertNoOwnedHeading(args.text!, "section text");
    text = replaceSectionInBody(text, args.section, args.text!);
    patched.push("section");
  }
  if (args.replace !== undefined) {
    text = replaceEachInBody(text, args.replace, assertNoOwnedHeading);
    patched.push("replace");
  }
  if (args.add_checklist_items?.length) {
    text = appendChecklistItems(text, args.add_checklist_items).body;
    patched.push("add_checklist_items");
  }
  if (toggle_checkboxes?.length) {
    const result = toggleCheckboxesInBody(text, toggle_checkboxes);
    text = result.body;
    toggled = result.toggled;
    patched.push("toggle_checkboxes");
  }
  const bodyWrite = patched.length > 0;
  const scalars: RevisionScalarsPatch = {};
  if (title !== undefined) {
    scalars.title = title;
    patched.push("title");
  }
  if (description !== undefined) {
    scalars.description = description;
    patched.push("description");
  }
  if (role !== undefined) {
    scalars.role = role;
    patched.push("role");
  }
  if (args.change_ref !== undefined) {
    scalars.change_ref = args.change_ref;
    patched.push("change_ref");
  }
  if (patched.length === 0) {
    throw blocked("patch_node_territory needs at least one of title, description, role, body, section, replace, add_checklist_items, toggle_checkboxes, or change_ref.");
  }

  const paths: string[] = [];
  // A change ref describes the revision, not its contract, and a tick is evidence of work done.
  const contractWrite = patched.some((f) => f !== "change_ref" && f !== "toggle_checkboxes");
  const reset = contractWrite && revisionFor(node, change)?.state === "ready" ? revisionReadinessReset(change) : null;
  const scalarWrite = Object.keys(scalars).length > 0;
  if (bodyWrite || scalarWrite || reset) {
    // Body, scalars, and the readiness reset land in one write of the revision file.
    const written = writeRevision(node, change, {
      ...(bodyWrite ? { body: text } : {}),
      ...(scalarWrite ? { scalars } : {}),
      ...(reset ? { state: "draft" as const } : {}),
    });
    paths.push(...written.changed_files);
  }
  refreshPersistedMap();
  return {
    node_id: node.id,
    patched_fields: patched,
    slot: "next",
    change,
    path: revisionRelativeFilePath(node, change),
    ...(toggled ? { toggled } : {}),
    ...(reset ? { readiness_reset: reset } : {}),
    changed_files: changedFiles(paths),
  };
}

function writeNodeTerritory(graph: MindPlanGraph, args: PatchTerritoryArgs, wordingOnly = false): Record<string, unknown> {
  const node_id = args.node_id!;
  const { title, description, role, body, toggle_checkboxes } = args;
  validateChangeInput(args);
  if ((args.section === undefined) !== (args.text === undefined)) {
    throw blocked('patch_node_territory section needs both section ("## Heading") and text.');
  }
  if (body !== undefined && (args.section !== undefined || args.replace !== undefined)) {
    throw blocked("patch_node_territory body replaces the whole body; do not combine it with section or replace.");
  }
  const node = findNode(graph, node_id);
  const resolvedSlot: TerritorySlot = "current";
  // A wording fix may reword a shipped node's title and description in place.
  if (title !== undefined && !wordingOnly) {
    assertPipelineTerritoryScalarsEditable(node, "title", resolvedSlot);
  }
  if (description !== undefined && !wordingOnly) {
    assertPipelineTerritoryScalarsEditable(node, "description", resolvedSlot);
  }
  if (role !== undefined) {
    if (!isFoundationRole(role)) {
      throw blocked(`invalid Foundation role "${role}".`);
    }
    assertPipelineTerritoryScalarsEditable(node, "role", resolvedSlot);
  }
  const changeWrite = args.change !== undefined || args.change_ref !== undefined;
  if (changeWrite) {
    if (!isPipelineNodeType(node.type)) {
      throw blocked(`change applies to Foundations, Interactions, and Interfaces; "${node_id}" is a ${node.type}.`);
    }
    if (node.shipped_at) throw blocked(`"${node_id}" is shipped; a change id belongs to a revision (open_next).`);
  }
  const result = patchNodeTerritoryStore(node, {
    // The store hands over the body every edit of the call leaves, before it writes anything.
    checkBody: (before, after) => {
      if (wordingOnly) assertWordingOnly(node, before, after);
    },
    title,
    description,
    role,
    body,
    toggle_checkboxes,
    add_checklist_items: args.add_checklist_items,
    section: args.section !== undefined ? { heading: args.section, text: args.text! } : undefined,
    replace: args.replace,
    change: args.change,
    change_ref: args.change_ref,
    slot: resolvedSlot,
  });
  const pathWritten = territoryPath(node, result.slot);
  const { readinessReset, ...written } = result;
  const readiness = readinessResult(node, result.slot, readinessReset);
  return {
    node_id,
    ...written,
    path: pathWritten,
    ...readinessFields(readiness.reset),
    changed_files: changedFiles([pathWritten, ...readiness.files]),
  };
}
