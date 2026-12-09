/**
 * Import and ownership integrity rules shared by the check, the claim step, and the
 * ship gate. Pure graph + disk reads: no territory writes.
 */

import * as fs from "fs";
import * as path from "path";
import type {
  EdgeType,
  MindPlanGraph,
  MindPlanNode,
} from "../f-domain-model/types.js";
import { isInactiveNode, isPipelineNodeType, isProductionState } from "../f-domain-model/types.js";
import {
  claimEntryExists,
  expandClaims,
  isGlobClaim,
  namesPath,
  validateClaimPath,
} from "../f-source-index/claims.js";
import { decisionGateSettings, loadProjectConfig } from "../f-source-index/config.js";
import {
  collectOtherClaims,
  isDominatedFolder,
  schemaClaimEntries,
  type OtherClaims,
} from "../f-source-index/dominance.js";
import { applyDelta, openChanges, revisionFor } from "../f-revision-model/index.js";
import { baseCommit } from "../f-baselines/base.js";
import { knownViolations, type KnownViolations } from "../f-baselines/violations.js";
import type { CheckBase } from "../f-source-index/git.js";
import { listResolvedImports, type ResolvedImport } from "../f-source-index/imports.js";
import {
  buildOwnershipIndex,
  claimantsOf,
  exclusiveOwner,
  type OwnershipBuckets,
} from "../f-source-index/ownership.js";
import { listUniverseFiles } from "../f-source-index/universe.js";
import {
  countCheckboxesInText,
  splitContext,
  withoutOwnedSections,
} from "../f-territory-store/store.js";
import {
  assertAcyclicDependsOn,
  blocked,
  effectiveRole,
  importAllowed,
  liveGraph,
  nodeUnder,
  revisionGraph,
  revisionViews,
} from "./rules.js";
import { slotSource } from "./shape.js";
import { testImportAllowed } from "./test-imports.js";

const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

/** The exact write that makes an import legal, when one exists. */
export type ImportFix = {
  tool: "link_nodes";
  args: { source_id: string; target_id: string; edge_type: EdgeType };
};

export type ImportViolation = {
  file: string;
  imports: string;
  from_owner: string;
  to_owner: string;
  /** Present when a graph edge would make the import legal. */
  fix: ImportFix | null;
  /** Present when no edge can make the import legal. */
  not_allowed: string | null;
  message: string;
  /**
   * Found only through a next-slot or released claim, which the check did not scan before.
   * The check reports it as a warning for one release before it Blocks.
   */
  advisory: boolean;
  /** The change whose open revision claims the file, when the owner claims it only through revisions. */
  change?: string;
  /** True when the base commit already has this import, so it can be recorded as a known violation (SPEC §1.8). */
  recordable?: boolean;
};

/** A listed import the scan met and did not report: an accepted known violation (SPEC §1.8). */
export type KnownHit = { file: string; imports: string; from_owner: string; to_owner: string; from_type: string; to_type: string };

/**
 * What an import scan consults and collects about known violations: `known` is the list (null
 * judges with no tolerance, undefined loads the project's), `hits` receives each tolerated import.
 */
export type ImportTolerance = { known?: KnownViolations | null; hits?: KnownHit[] };

type ScanOptions = ImportTolerance & { releasedTargets?: boolean };

/**
 * The list for each root, measured against the default base commit, for the current synchronous
 * call. A status walk runs its gates twice per member, and reading what the base commit's copies
 * import costs time per listed file, so one reading serves the call. No gate writes the list.
 */
let knownByRoot: Map<string, KnownViolations> | null = null;

/** The known-violations list as the import rule reads it for the checkout at `root` (SPEC §1.8). */
export function loadKnownViolations(root: string, base?: CheckBase | null): KnownViolations {
  if (base !== undefined) return knownViolations(baseCommit(root, base), root);
  if (!knownByRoot) {
    knownByRoot = new Map();
    setImmediate(() => {
      knownByRoot = null;
    });
  }
  let hit = knownByRoot.get(root);
  if (!hit) knownByRoot.set(root, (hit = knownViolations(baseCommit(root), root)));
  return hit;
}

function toleranceOf(root: string, opts: ImportTolerance): KnownViolations | null {
  return opts.known === undefined ? loadKnownViolations(root) : opts.known;
}

/**
 * Resolved imports for the current synchronous call, by root and file. One status walk judges the
 * same files for every member it ships, and each read lexes the file, so a result is reused until
 * the event loop turns (as claim expansions are). Tool calls are synchronous and write no source.
 */
let importCache: Map<string, ResolvedImport[]> | null = null;

function importsOf(file: string, root: string): ResolvedImport[] {
  if (!importCache) {
    importCache = new Map();
    setImmediate(() => {
      importCache = null;
    });
  }
  const key = `${root}\0${file}`;
  let hit = importCache.get(key);
  if (!hit) importCache.set(key, (hit = listResolvedImports(file, root)));
  return hit;
}

/**
 * Says on each violation what the known-violations list says about it (SPEC §1.8): a listed one
 * the base commit does not accept, and one it would accept, which then names the call that
 * records it and is marked `recordable`.
 */
function withRecordHints(found: ImportViolation[], known: KnownViolations | null): ImportViolation[] {
  if (!known || found.length === 0) return found;
  known.prime(found.map((v) => v.file));
  return found.map((v) => {
    const refusal = known.refusal(v.file, v.imports);
    if (known.listed(v.file, v.imports)) {
      const why =
        refusal === "unlisted"
          ? "there is no base branch to compare with, and at the last commit this import was not listed and both files already had a shipped owner: record it from a branch of the base branch (set config base when that branch is not main or master)"
          : `the branch added this import: only an import ${known.baseLabel || "the base branch"} already had can be listed`;
      return { ...v, message: `${v.message} It is listed as a known violation, but ${why}.` };
    }
    if (refusal === "unlisted") {
      return {
        ...v,
        message: `${v.message} It cannot be recorded as a known violation here: there is no base branch to compare with, and both files already had a shipped owner at the last commit (work on a branch of the base branch, and set config base when that branch is not main or master).`,
      };
    }
    if (refusal !== null) return v;
    const lead = known.measured
      ? `It already exists on ${known.baseLabel}: change the model or the code, or record it as a known violation`
      : "Change the model or the code, or record it as a known violation";
    return {
      ...v,
      recordable: true,
      message: `${v.message} ${lead}: set_implementation_files({ node_id: "${v.from_owner}", known_violations: "record" }).`,
    };
  });
}

/**
 * The change a per-node gate judges `node` under: `change` when given, else the change of the
 * revision its `next` views (a `nodeUnder` / `graphUnder` node, or the loader's single-revision
 * view), else none (live).
 */
export function gateChange(node: MindPlanNode, change?: string): string | null {
  if (change !== undefined) return change;
  const viewed = node.next?.change;
  return viewed && revisionFor(node, viewed) ? viewed : null;
}

/** The graph a gate judges under: live plus that change's revisions, or live. */
function judgeGraph(graph: MindPlanGraph, change: string | null): MindPlanGraph {
  return change === null ? liveGraph(graph) : revisionGraph(graph, change);
}

/** The node as it stands in `g` (a view), or the input when `g` does not hold it. */
function inGraph(g: MindPlanGraph, node: MindPlanNode): MindPlanNode {
  return g.nodes.find((n) => n.id === node.id) ?? node;
}

/** The claim entries of a node's active slot in its graph view: its revision's next view, or live. */
function activeClaims(node: MindPlanNode): string[] {
  return (node.next ? node.next.implements : node.implements) ?? [];
}

function formatFix(fix: ImportFix): string {
  return `Fix: ${fix.tool}(${JSON.stringify(fix.args)}).`;
}

function wouldCycle(graph: MindPlanGraph, source: string, target: string): boolean {
  try {
    assertAcyclicDependsOn(graph, source, target);
    return false;
  } catch {
    return true;
  }
}

/** What to do about an illegal import `from` -> `to`: an edge to add, or why it can never be legal. */
function resolveImportRemedy(
  from: MindPlanNode,
  to: MindPlanNode,
  graph: MindPlanGraph
): { fix: ImportFix | null; not_allowed: string | null } {
  const link = (edge_type: EdgeType): ImportFix => ({
    tool: "link_nodes",
    args: { source_id: from.id, target_id: to.id, edge_type },
  });

  if (from.type === "Interaction") {
    if (to.type === "Foundation") return { fix: link("depends_on"), not_allowed: null };
    if (to.type === "Interaction") {
      return {
        fix: null,
        not_allowed:
          "not allowed: an Interaction may not import another Interaction (Interaction Independence). Move the shared code into a Foundation both depend on.",
      };
    }
    return { fix: null, not_allowed: "not allowed: an Interaction may not import an Interface." };
  }

  if (from.type === "Interface") {
    if (to.type === "Foundation") return { fix: link("depends_on"), not_allowed: null };
    if (to.type === "Interaction") return { fix: link("exposes"), not_allowed: null };
    return { fix: null, not_allowed: "not allowed: an Interface may not import another Interface." };
  }

  if (from.type === "Foundation") {
    if (to.type === "Foundation") {
      if (wouldCycle(graph, from.id, to.id)) {
        return {
          fix: null,
          not_allowed: `not allowed: "${from.id}" depends_on "${to.id}" would create a dependency cycle.`,
        };
      }
      return { fix: link("depends_on"), not_allowed: null };
    }
    if ((to.type === "Interface" || to.type === "Interaction") && effectiveRole(from) === "assembler") {
      // An Assembler may import the nodes that depend on it: the edge that makes it legal is theirs.
      return { fix: { tool: "link_nodes", args: { source_id: to.id, target_id: from.id, edge_type: "depends_on" } }, not_allowed: null };
    }
    if (to.type === "Interface") {
      return {
        fix: link("mounts"),
        not_allowed:
          "not allowed: a Foundation may not import an Interface unless it mounts it. If this file is a composition root (registry, route dispatcher), declare the mount.",
      };
    }
    return { fix: null, not_allowed: "not allowed: a Foundation may not import an Interaction." };
  }

  return { fix: null, not_allowed: "not allowed." };
}

function describeTarget(to: MindPlanNode): string {
  return (
    `owner "${to.id}" / ${to.type}` +
    `${to.type === "Foundation" ? ` role=${effectiveRole(to) ?? "?"}` : ""}`
  );
}

/**
 * Illegal imports of `files`, all owned by `owner`. Targets resolve through `buckets`;
 * a target the buckets do not own yet but `selfFiles` contains counts as the owner's own.
 */
function scanFiles(
  graph: MindPlanGraph,
  buckets: OwnershipBuckets,
  root: string,
  owner: MindPlanNode,
  files: string[],
  selfFiles?: Set<string>,
  opts: ScanOptions = {}
): ImportViolation[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out: ImportViolation[] = [];
  for (const file of files) {
    if (!SOURCE_FILE.test(file)) continue;
    for (const edge of importsOf(file, root)) {
      if (selfFiles?.has(edge.to)) continue;
      let toOwnerId = exclusiveOwner(buckets, edge.to);
      let viaReleased = false;
      if (!toOwnerId && opts.releasedTargets && buckets.released.has(edge.to)) {
        toOwnerId = buckets.released.get(edge.to)!;
        viaReleased = true;
      }
      if (!toOwnerId) continue;
      const to = byId.get(toOwnerId);
      if (!to) continue;
      if (importAllowed(owner, to, graph) || testImportAllowed(graph, buckets, file, to)) continue;
      // An accepted known violation is not reported (SPEC §1.8).
      if (opts.known?.tolerates(file, edge.to)) {
        opts.hits?.push({ file, imports: edge.to, from_owner: owner.id, to_owner: to.id, from_type: owner.type, to_type: to.type });
        continue;
      }
      const remedy = resolveImportRemedy(owner, to, graph);
      const base =
        `imports: "${file}" (owner "${owner.id}") may not import "${edge.to}" (${describeTarget(to)}).`;
      const message = remedy.fix
        ? `${base} ${formatFix(remedy.fix)}`
        : `${base} ${remedy.not_allowed ?? ""}`.trimEnd();
      out.push({
        file,
        imports: edge.to,
        from_owner: owner.id,
        to_owner: to.id,
        fix: remedy.fix,
        not_allowed: remedy.fix ? null : remedy.not_allowed,
        message,
        advisory: viaReleased,
      });
    }
  }
  return out;
}

/**
 * One view of the graph the import and ownership rules run under: live when `change` is null, else live plus that change's open revisions only.
 */
type RulePass = { change: string | null; graph: MindPlanGraph; buckets: OwnershipBuckets };

function rulePass(graph: MindPlanGraph, root: string, change: string | null): RulePass {
  const g = judgeGraph(graph, change);
  return { change, graph: g, buckets: buildOwnershipIndex(g, root) };
}

/**
 * The change a pre-ship member is judged under: a pre-ship, active Foundation, Interaction, or
 * Interface sees its own change's revisions on shipped co-members (an edge the change adds to a
 * shipped node is in place for it). Null for any other node.
 */
export function preShipChange(node: MindPlanNode): string | null {
  if (!isPipelineNodeType(node.type) || node.shipped_at || isInactiveNode(node)) return null;
  return node.change || null;
}

/**
 * The live pass for `node`: live, except that a pre-ship member of a change
 * sees that change's revisions (`revisionGraph`). Its `change` stays null: the node's own claims
 * are live ones, so violations are not tagged as a revision's.
 */
function livePassFor(graph: MindPlanGraph, root: string, node: MindPlanNode): RulePass {
  const own = preShipChange(node);
  if (own === null) return rulePass(graph, root, null);
  const g = revisionGraph(graph, own);
  return { change: null, graph: g, buckets: buildOwnershipIndex(g, root) };
}

/** One owner's view of one file: the pass it is judged under and whether that claim alone is advisory. */
type OwnerView = { pass: RulePass; owner: MindPlanNode; advisory: boolean };

/**
 * The import rule on one owner's files under one pass: the single scan both the check and the
 * per-transition gate run (`scanFiles` over the pass's graph and ownership).
 */
function scanUnder(pass: RulePass, root: string, owner: MindPlanNode, files: string[], self?: Set<string>, opts: ScanOptions = {}): ImportViolation[] {
  const found = scanFiles(pass.graph, pass.buckets, root, owner, files, self, opts);
  return pass.change === null ? found : found.map((v) => ({ ...v, change: pass.change! }));
}

/**
 * Illegal imports into `targets` (the files of `node`) from the files other owners hold in this
 * pass: the other half of the import rule on a node's files. A claim on a file that another
 * node's file already imports can break that node's imports, so the claim reply and the ship gate
 * judge both directions (SPEC §5.2 Rule 5).
 */
function scanIncoming(
  graph: MindPlanGraph,
  pass: RulePass,
  root: string,
  node: MindPlanNode,
  targets: Set<string>,
  opts: ScanOptions
): ImportViolation[] {
  if (targets.size === 0) return [];
  const byId = new Map(pass.graph.nodes.map((n) => [n.id, n]));
  const mayImport = importerFilter(targets, root);
  // The check reports an import only when every view in which its owner claims the file finds it
  // illegal (`findAllImportViolations`): another revision of the importer that is being built and
  // makes the import legal clears it here too.
  const otherViews = new Map<string, RulePass>();
  const legalElsewhere = (ownerId: string, file: string): boolean => {
    const original = graph.nodes.find((n) => n.id === ownerId);
    for (const change of original ? openChanges(original) : []) {
      if (change === pass.change) continue;
      let view = otherViews.get(change);
      if (!view) otherViews.set(change, (view = rulePass(graph, root, change)));
      const owner = view.graph.nodes.find((n) => n.id === ownerId);
      const target = view.graph.nodes.find((n) => n.id === node.id);
      if (!owner || !target || !expandClaims(activeClaims(owner), root).includes(file)) continue;
      if (importAllowed(owner, target, view.graph) || testImportAllowed(view.graph, view.buckets, file, target)) return true;
    }
    return false;
  };
  const out: ImportViolation[] = [];
  const owned = [...new Set([...pass.buckets.live.keys(), ...pass.buckets.next.keys()])].sort((a, b) => a.localeCompare(b));
  for (const file of owned) {
    if (targets.has(file) || !SOURCE_FILE.test(file)) continue;
    const ownerId = exclusiveOwner(pass.buckets, file);
    if (!ownerId || ownerId === node.id) continue;
    if (!mayImport(file)) continue;
    if (!importsOf(file, root).some((edge) => targets.has(edge.to))) continue;
    const owner = byId.get(ownerId);
    if (!owner) continue;
    const found = scanUnder(pass, root, owner, [file], undefined, opts).filter((v) => targets.has(v.imports));
    if (found.length > 0 && !legalElsewhere(ownerId, file)) out.push(...found);
  }
  return out;
}

/** A specifier made of dots and slashes only (`.`, `..`, `../..`): how a folder's index file is imported without naming it. */
const DOT_SPECIFIER = /['"]\.{1,2}(?:\/\.{1,2})*\/?['"]/;

/**
 * A cheap test for "this file cannot import any of `targets`", so the incoming scan lexes and
 * resolves only the files that might: a specifier that reaches a file names that file (up to its
 * first dot) or, for an index file, its folder or a path of dots. Reading a file's text is far
 * cheaper than resolving its imports, and the scan runs over every owned file. With an exact
 * tsconfig path alias a specifier can be any word, so then every file passes.
 */
function importerFilter(targets: Set<string>, root: string): (file: string) => boolean {
  const everyFile = () => true;
  try {
    const raw = fs.readFileSync(path.join(root, "tsconfig.json"), "utf-8");
    const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const paths = (JSON.parse(cleaned) as { compilerOptions?: { paths?: Record<string, unknown> } }).compilerOptions?.paths;
    if (paths && Object.keys(paths).some((alias) => !alias.includes("*"))) return everyFile;
  } catch {
    // No tsconfig, or one the import resolver cannot read either: no alias is in play.
  }
  const names = new Set<string>();
  let indexTarget = false;
  for (const target of targets) {
    const parts = target.split("/");
    const stem = parts[parts.length - 1].split(".")[0];
    if (!stem) return everyFile;
    if (stem !== "index") {
      names.add(stem);
      continue;
    }
    indexTarget = true;
    names.add("index");
    if (parts.length > 1) names.add(parts[parts.length - 2]);
  }
  const needles = [...names];
  return (file) => {
    const text = textOf(file, root);
    if (text === null) return false;
    return needles.some((needle) => text.includes(needle)) || (indexTarget && DOT_SPECIFIER.test(text));
  };
}

/**
 * File texts for the current synchronous call, by root and file (null: not readable). A status
 * walk runs the incoming scan once per gate, and each scan tests every owned file.
 */
let textCache: Map<string, string | null> | null = null;

function textOf(file: string, root: string): string | null {
  if (!textCache) {
    textCache = new Map();
    setImmediate(() => {
      textCache = null;
    });
  }
  const key = `${root}\0${file}`;
  let hit = textCache.get(key);
  if (hit === undefined) {
    try {
      hit = fs.readFileSync(path.join(root, ...file.split("/")), "utf-8");
    } catch {
      hit = null;
    }
    textCache.set(key, hit);
  }
  return hit;
}

/**
 * Every illegal import across the ownership universe (the check's import rule). Each file is
 * scanned as every node that claims it, in every view it claims it in: live (live and released
 * claims, under the live graph) and each open revision (under `revisionGraph` of
 * its change, its file owners resolved for that change). An import is reported for an owner only
 * when every view in which that owner claims the file finds it illegal, so a revision that adds
 * the edge an import needs clears it. Import targets resolve through released claims too. A
 * violation the exclusive-owner scan alone would not find is `advisory`. `buckets` is accepted for
 * callers that built one; each view builds its own.
 */
export function findAllImportViolations(
  graph: MindPlanGraph,
  _buckets: OwnershipBuckets,
  root: string,
  universe: string[] = listUniverseFiles(root),
  tolerance: ImportTolerance = {}
): ImportViolation[] {
  const known = toleranceOf(root, tolerance);
  const scan: ScanOptions = { releasedTargets: true, known, hits: tolerance.hits };
  const live = rulePass(graph, root, null);
  const passes = new Map<string, RulePass>();
  const passFor = (change: string): RulePass => {
    let p = passes.get(change);
    if (!p) passes.set(change, (p = rulePass(graph, root, change)));
    return p;
  };
  // A pre-ship member of a change is judged seeing that change's revisions (`livePassFor`).
  const memberPasses = new Map<string, RulePass>();
  const livePass = (owner: MindPlanNode): RulePass => {
    const own = preShipChange(owner);
    if (own === null) return live;
    let p = memberPasses.get(own);
    if (!p) memberPasses.set(own, (p = livePassFor(graph, root, owner)));
    return p;
  };
  const out: ImportViolation[] = [];
  for (const file of universe) {
    const views = new Map<string, OwnerView[]>();
    const add = (id: string, view: OwnerView) => views.set(id, [...(views.get(id) ?? []), view]);
    const exclusive = exclusiveOwner(live.buckets, file);
    for (const c of claimantsOf(live.buckets, file)) {
      if (c.via === "revision") continue;
      const liveOwner = live.graph.nodes.find((n) => n.id === c.id);
      if (!liveOwner) continue;
      const pass = livePass(liveOwner);
      if (views.get(c.id)?.some((v) => v.pass === pass)) continue;
      const owner = inGraph(pass.graph, liveOwner);
      // A live claim every open revision of its owner drops is released: its scan only warns.
      const open = openChanges(owner);
      const released = open.length > 0 && open.every((ch) => live.buckets.releasedByChange.get(ch)?.get(file) === owner.id);
      add(c.id, { pass, owner, advisory: c.id !== exclusive || released });
    }
    for (const r of live.buckets.revisions.get(file) ?? []) {
      const pass = passFor(r.change);
      const owner = pass.graph.nodes.find((n) => n.id === r.id);
      if (owner) add(r.id, { pass, owner, advisory: false });
    }
    for (const ownerViews of views.values()) {
      const found = ownerViews.map((v) =>
        scanUnder(v.pass, root, v.owner, [file], undefined, scan).map((x) => ({ ...x, advisory: x.advisory || v.advisory }))
      );
      for (const v of pickEveryView(found)) out.push(v);
    }
  }
  return withRecordHints(out, known);
}

/**
 * The violations every view found (keyed by imported file), one per import: the first view's,
 * not advisory when any view's is not.
 */
function pickEveryView(found: ImportViolation[][]): ImportViolation[] {
  if (found.length === 0) return [];
  if (found.length === 1) return found[0];
  const out: ImportViolation[] = [];
  for (const v of found[0]) {
    const same = found.map((list) => list.find((x) => x.imports === v.imports));
    if (same.some((x) => !x)) continue;
    const strict = same.find((x) => !x!.advisory);
    out.push(strict ?? v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Coverage fixes
// ---------------------------------------------------------------------------

/** One call of the fix that claims an unclaimed file for its probable owner. */
export type CoverageFixCall = {
  tool: "open_next" | "set_implementation_files";
  args: Record<string, unknown>;
};

/** Leading directory segments a claim names before any glob or file name. */
function claimDirSegments(claim: string): string[] {
  const parts = claim.replace(/\/$/, "").split("/");
  const firstGlob = parts.findIndex((p) => isGlobClaim(p));
  if (firstGlob >= 0) return parts.slice(0, firstGlob);
  return claim.endsWith("/") ? parts : parts.slice(0, -1);
}

/**
 * The non-retired pipeline node whose claim shares the longest directory prefix with `file`
 * (ties go to the lower id). Sharing only a top-level folder such as `src/` says nothing about
 * ownership, so a file two or more folders deep needs at least two shared folders. Null when
 * no claim is that close.
 */
export function probableOwner(graph: MindPlanGraph, file: string): MindPlanNode | null {
  const fileDirs = file.split("/").slice(0, -1);
  const minScore = Math.min(2, fileDirs.length);
  let best: { node: MindPlanNode; score: number } | null = null;
  const nodes = graph.nodes
    .filter(
      (n) => isPipelineNodeType(n.type) && n.state !== "cancelled" && n.state !== "deprecated"
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const node of nodes) {
    const revisionAdds = (node.open_revisions ?? []).flatMap((r) => r.implements.add);
    for (const raw of [...(node.implements ?? []), ...(node.next?.implements ?? []), ...revisionAdds]) {
      let claim: string;
      try {
        claim = validateClaimPath(raw);
      } catch {
        continue;
      }
      const dirs = claimDirSegments(claim);
      let score = 0;
      while (score < dirs.length && score < fileDirs.length && dirs[score] === fileDirs[score]) {
        score++;
      }
      if (score > 0 && score >= minScore && (!best || score > best.score)) best = { node, score };
    }
  }
  return best?.node ?? null;
}

/**
 * What one check run shares across its Coverage fixes: the schema globs (config read once) and
 * each shipped owner's view of the other nodes' claims (expanded once per owner, not per file).
 */
export interface CoverageFixContext {
  schemaGlobs: string[];
  othersByOwner: Map<string, OtherClaims>;
}

export function createCoverageFixContext(root: string): CoverageFixContext {
  return {
    schemaGlobs: decisionGateSettings(loadProjectConfig(root)).schema_files,
    othersByOwner: new Map(),
  };
}

/**
 * The calls that add `file` to the owner's active claim list: its open revision (named by change
 * when it has several), else live. A shipped owner with no open revision opens one first, unless
 * the file's folder is one it dominates and the file is not a migration or schema file (then the
 * claim is additive in place).
 */
export function coverageFix(
  graph: MindPlanGraph,
  root: string,
  owner: MindPlanNode,
  file: string,
  ctx: CoverageFixContext = createCoverageFixContext(root)
): CoverageFixCall[] {
  const inPlace = (): boolean => {
    if (schemaClaimEntries([file], ctx.schemaGlobs, root).length > 0) return false;
    let others = ctx.othersByOwner.get(owner.id);
    if (!others) {
      others = collectOtherClaims(graph, owner.id, root);
      ctx.othersByOwner.set(owner.id, others);
    }
    return isDominatedFolder(graph, owner.id, path.posix.dirname(file), root, [file], others);
  };
  // The claim goes into the owner's open revision; with several, the first, named by change.
  const open = openChanges(owner);
  if (open.length > 0) {
    return [
      {
        tool: "set_implementation_files",
        args: open.length > 1 ? { node_id: owner.id, change: open[0], add: [file] } : { node_id: owner.id, add: [file] },
      },
    ];
  }
  if (owner.shipped_at && !inPlace()) {
    return [
      { tool: "open_next", args: { node_id: owner.id, change: "<change-id>" } },
      { tool: "set_implementation_files", args: { node_id: owner.id, change: "<change-id>", add: [file] } },
    ];
  }
  return [{ tool: "set_implementation_files", args: { node_id: owner.id, add: [file] } }];
}

/** `Fix: a({...}) then b({...}).` */
export function formatCoverageFix(calls: CoverageFixCall[]): string {
  return `Fix: ${calls.map((c) => `${c.tool}(${JSON.stringify(c.args)})`).join(" then ")}.`;
}

// ---------------------------------------------------------------------------
// Route families
// ---------------------------------------------------------------------------

const ROUTE_FILE =
  /^(page|route|layout|template|loading|error|not-found|default)\.(ts|tsx|js|jsx|mjs|cjs|md|mdx)$/;

/** A route segment that names a fixed path (not `[param]`, `(group)`, or `@slot`). */
function isStaticSegment(segment: string): boolean {
  return !/^[[(@]/.test(segment);
}

const LAYOUT_FILE = /^layout\.(ts|tsx|js|jsx|mjs|cjs)$/;

/**
 * App Router roots: `app/` folders (at any depth) that hold a root layout, directly or inside a
 * route group (`app/(site)/layout.tsx`). An `app/` folder without one is not a router.
 */
export function appRouterRoots(universe: string[]): Set<string> {
  const roots = new Set<string>();
  for (const file of universe) {
    const parts = file.split("/");
    if (!LAYOUT_FILE.test(parts[parts.length - 1])) continue;
    const dirs = parts.slice(0, -1);
    const last = dirs[dirs.length - 1];
    if (last === "app") roots.add(dirs.join("/"));
    else if (dirs.length >= 2 && /^\(.*\)$/.test(last) && dirs[dirs.length - 2] === "app") {
      roots.add(dirs.slice(0, -1).join("/"));
    }
  }
  return roots;
}

/**
 * The route family of an App Router route file: its folder cut after the last static segment
 * below the router root, so `app/sites/[site]/[lang]/blog/[slug]/page.tsx` → `app/sites/[site]/[lang]/blog/`.
 * Null for a file that is not a route file under one of `roots` (see `appRouterRoots`).
 */
export function routeFamilyOf(file: string, roots: Set<string>): string | null {
  const parts = file.split("/");
  if (!ROUTE_FILE.test(parts[parts.length - 1])) return null;
  const dirs = parts.slice(0, -1);
  let appIndex = -1;
  for (let i = 0; i < dirs.length; i++) {
    if (dirs[i] === "app" && roots.has(dirs.slice(0, i + 1).join("/"))) {
      appIndex = i;
      break;
    }
  }
  if (appIndex < 0) return null;
  let end = appIndex;
  for (let i = appIndex + 1; i < dirs.length; i++) {
    if (isStaticSegment(dirs[i])) end = i;
  }
  return `${dirs.slice(0, end + 1).join("/")}/`;
}

function describeRouteOwner(node: MindPlanNode): string {
  if (node.type === "Foundation") {
    const role = effectiveRole(node);
    return `"${node.id}" (${role === "assembler" ? "Assembler" : `Foundation${role ? ` ${role}` : ""}`})`;
  }
  return `"${node.id}" (${node.type})`;
}

/**
 * Warnings for route families whose route files have more than one owner. The rule: the
 * Assembler owns routes that dispatch to whichever template is active; a template's
 * Interface owns only routes that exist for that template alone.
 */
export function routeFamilySplits(
  graph: MindPlanGraph,
  buckets: OwnershipBuckets,
  universe: string[]
): string[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const families = new Map<string, Map<string, string[]>>();
  const roots = appRouterRoots(universe);
  for (const file of universe) {
    const family = routeFamilyOf(file, roots);
    if (!family) continue;
    const ownerId = exclusiveOwner(buckets, file);
    if (!ownerId) continue;
    let owners = families.get(family);
    if (!owners) {
      owners = new Map();
      families.set(family, owners);
    }
    owners.set(ownerId, [...(owners.get(ownerId) ?? []), file]);
  }
  const warnings: string[] = [];
  for (const [family, owners] of [...families].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (owners.size < 2) continue;
    const list = [...owners.keys()]
      .sort()
      .map((id) => {
        const node = byId.get(id);
        const files = owners.get(id)!;
        const shown = files.slice(0, 2).map((f) => `"${f}"`).join(", ");
        return `${node ? describeRouteOwner(node) : `"${id}"`} owns ${shown}${files.length > 2 ? ", ..." : ""}`;
      })
      .join("; ");
    warnings.push(
      `routes: route family "${family}" is split: ${list}. ` +
        `The Assembler owns routes that dispatch to whichever template is active; ` +
        `a template's Interface owns only routes that exist for that template alone. ` +
        `Move the family's routes to one owner with set_implementation_files.`
    );
  }
  return warnings;
}

/**
 * Illegal imports of the files `claimed` by `node` (claim entries; directories end in `/`), out
 * of them and into them from other owners' files. Used when files are claimed, so a missing edge
 * is reported with its link_nodes call, and a claim on a file another node already imports shows
 * what it would break. With `change`, the claim is judged under `revisionGraph(graph, change)`
 * (the node's revision of it). Plans count as owners here: a claim is judged on what it will be.
 */
export function findImportViolationsForClaim(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  claimed: string[],
  change?: string,
  tolerance: ImportTolerance = {}
): ImportViolation[] {
  if (!isPipelineNodeType(node.type)) return [];
  const pass = change === undefined ? { change: null, graph, buckets: buildOwnershipIndex(graph, root) } : rulePass(graph, root, change);
  const files = expandClaims(claimed, root);
  const self = new Set(files);
  const owner = inGraph(pass.graph, node);
  const known = toleranceOf(root, tolerance);
  const scan: ScanOptions = { known, hits: tolerance.hits };
  return withRecordHints([...scanUnder(pass, root, owner, files, self, scan), ...scanIncoming(graph, pass, root, owner, self, scan)], known);
}

/**
 * Illegal imports of the node's active-slot files: its revision of `gateChange(node, change)`
 * under that change's graph, else its live files under the live graph. The same
 * scan the check runs, restricted to this owner and view.
 */
export function findImportViolationsForNode(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  change?: string,
  options: ImportTolerance & { incoming?: boolean } = {}
): ImportViolation[] {
  if (!isPipelineNodeType(node.type)) return [];
  const c = gateChange(node, change);
  const pass = c === null ? livePassFor(graph, root, node) : rulePass(graph, root, c);
  const owner = inGraph(pass.graph, node);
  const files = expandClaims(activeClaims(owner), root);
  const self = new Set(files);
  const known = toleranceOf(root, options);
  const scan: ScanOptions = { known, hits: options.hits };
  const found = scanUnder(pass, root, owner, files, self, scan);
  // The ship gate also judges what other owners' files import from this node's files.
  if (options.incoming) found.push(...scanIncoming(graph, pass, root, owner, self, scan));
  return withRecordHints(found, known);
}

/** Every file a shipped, non-retired node claims live: such a file is no longer unmapped (SPEC §1.8). */
export function shippedOwnedFiles(graph: MindPlanGraph, root: string): Set<string> {
  const out = new Set<string>();
  for (const n of graph.nodes) {
    if (!isPipelineNodeType(n.type) || !n.shipped_at || isInactiveNode(n)) continue;
    for (const f of expandClaims(n.implements, root)) out.add(f);
  }
  return out;
}

/** Two nodes claiming one file in one view; `change` is the view's (null for live). */
export type OwnershipConflict = { file: string; a: string; b: string; change: string | null };

/**
 * The change a node's claim belongs to in a view: the view's change when the node claims through
 * its revision of it, else its own change when it is a pre-ship member (`preShipChange`), else none.
 */
function claimChange(n: MindPlanNode, view: string | null): string | null {
  return view !== null && revisionFor(n, view) ? view : preShipChange(n);
}

/**
 * The ownership rule under one view: every file two non-retired pipeline nodes claim in their
 * active slot there (next or revision view, else live). A pair is judged in the view of the
 * change its claims belong to (`claimChange`): live when neither belongs to one; change A's view
 * when one or both belong to A and the other to none (a pre-ship member or revision of A against
 * a live or no-change claim, or two of A's). Claims of different changes never conflict (see
 * `crossChangeClaimWarnings`).
 */
function ownershipConflictsUnder(
  pass: { change: string | null; graph: MindPlanGraph },
  root: string,
  filesOf: (n: MindPlanNode) => string[] = (n) => expandClaims(activeClaims(n), root)
): OwnershipConflict[] {
  const claims = new Map<string, string[]>();
  for (const n of pass.graph.nodes) {
    if (!isPipelineNodeType(n.type) || n.state === "cancelled" || n.state === "deprecated") continue;
    for (const f of new Set(filesOf(n))) claims.set(f, [...(claims.get(f) ?? []), n.id]);
  }
  const byId = new Map(pass.graph.nodes.map((n) => [n.id, n]));
  const side = (id: string) => claimChange(byId.get(id)!, pass.change);
  const out: OwnershipConflict[] = [];
  for (const [file, ids] of claims) {
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const [x, y] = [side(ids[i]), side(ids[j])];
        // Another change's claim, or (under a change) a pair live already judges: not this view's.
        if ((x !== null && x !== pass.change) || (y !== null && y !== pass.change)) continue;
        if (pass.change !== null && x === null && y === null) continue;
        out.push({ file, a: ids[i], b: ids[j], change: pass.change });
      }
    }
  }
  return out;
}

/**
 * Every ownership conflict: the live view's, then each open change's (live plus that change's
 * revisions; pairs with a claim of that change, `ownershipConflictsUnder`). The check and the per-transition gate (`findOwnershipConflicts`) share it. Live
 * claims are expanded once; a change's view re-expands only the nodes it revises.
 */
export function findAllOwnershipConflicts(graph: MindPlanGraph, root: string): OwnershipConflict[] {
  const changes = new Set<string>();
  for (const n of graph.nodes) for (const c of openChanges(n)) changes.add(c);
  for (const n of graph.nodes) {
    const own = preShipChange(n);
    if (own !== null) changes.add(own);
  }
  const live = liveGraph(graph);
  const liveFiles = new Map(live.nodes.map((n) => [n.id, expandClaims(activeClaims(n), root)]));
  const all = [
    ...ownershipConflictsUnder({ change: null, graph: live }, root, (n) => liveFiles.get(n.id)!),
    ...[...changes].sort().flatMap((c) =>
      ownershipConflictsUnder({ change: c, graph: revisionGraph(graph, c) }, root, (n) =>
        revisionFor(n, c) ? expandClaims(activeClaims(n), root) : liveFiles.get(n.id) ?? expandClaims(activeClaims(n), root)
      )
    ),
  ];
  // A pair live already has (a revision kept the claim) is reported once, as live's; otherwise
  // once per change it conflicts under.
  const pairKey = (p: OwnershipConflict) => `${p.file}\n${[p.a, p.b].sort().join("\n")}`;
  const inLive = new Set(all.filter((p) => p.change === null).map(pairKey));
  const seen = new Set<string>();
  return all.filter((p) => {
    if (p.change !== null && inLive.has(pairKey(p))) return false;
    const key = `${pairKey(p)}\n${p.change ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The view a node's ownership is judged under: `gateChange`, else a pre-ship member's own change. */
function ownershipView(node: MindPlanNode, change?: string): string | null {
  return gateChange(node, change) ?? preShipChange(node);
}

/**
 * The pairs of one view (`ownershipConflictsUnder`): that change's, or live's. Another change's
 * pending claim is not in a node's view: it is that change's to clear (the check reports it under
 * that change, and `crossChangeClaimWarnings` warns across changes).
 */
function viewConflicts(graph: MindPlanGraph, root: string, view: string | null): OwnershipConflict[] {
  return ownershipConflictsUnder({ change: view, graph: judgeGraph(graph, view) }, root);
}

/** The node's own pairs among `viewConflicts(view)`, as gate messages. */
function nodeConflictMessages(pairs: OwnershipConflict[], node: MindPlanNode): string[] {
  return pairs
    .filter((p) => p.a === node.id || p.b === node.id)
    .map((p) => `ownership: "${p.file}" claimed by "${node.id}" and "${p.a === node.id ? p.b : p.a}".`);
}

/**
 * Active-slot files also claimed by another node, in the node's own view (`ownershipView`): its
 * revision of that change, or a pre-ship member's claims, judged under that change; a node of no
 * change, judged live. Other changes' pending claims never count here. A filter of the check's
 * rule.
 */
export function findOwnershipConflicts(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  change?: string
): string[] {
  const c = ownershipView(node, change);
  return nodeConflictMessages(viewConflicts(graph, root, c), node);
}

/** A pair `shipOwnershipConflicts` finds: `other` claims `file` live (or after the walk). */
type LiveClaimConflict = { file: string; other: string; message: string };

/**
 * The claims each node a scoped walk ships will hold once the whole walk is written (node id →
 * claim entries: its revision of the walked change applied, or a pre-ship node's own claims). A
 * walk is validated whole and writes nothing when any step Blocks, so only its end state counts.
 */
export type WalkClaims = ReadonlyMap<string, readonly string[]>;

/**
 * The ship gate's ownership rule: the node's claims as they stand after the ship (its revision of
 * `change`, else its live claims) against the live claims of every other shipped, non-retired
 * pipeline node (plain live, no change's revisions). A node may not ship onto a file another node
 * claims live: whichever ships second meets the first one's live claim. Inside a scoped walk
 * (`walk`), every other node that walk ships counts with its claims after the walk instead of its
 * live ones, so a file the walk moves between its nodes passes in any order, and a file two of
 * them still claim at the end Blocks. When the other node has an open revision of the shipping
 * node's change that drops the file, the message says to ship the whole change in one walk (which
 * passes in any order), or that revision first.
 */
function shipOwnershipConflicts(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  change: string | null,
  walk?: WalkClaims
): LiveClaimConflict[] {
  const live = liveGraph(graph);
  const after = change !== null && revisionFor(node, change) ? nodeUnder(node, change) : inGraph(live, node);
  const mine = new Set(expandClaims(activeClaims(after), root));
  if (mine.size === 0) return [];
  const own = change ?? preShipChange(node);
  const out: LiveClaimConflict[] = [];
  for (const n of live.nodes) {
    if (n.id === node.id || !isPipelineNodeType(n.type)) continue;
    const final = walk?.get(n.id);
    if (final === undefined && (!n.shipped_at || n.state === "cancelled" || n.state === "deprecated")) continue;
    const shared = [...new Set(expandClaims(final ? [...final] : activeClaims(n), root))].filter((f) => mine.has(f));
    if (shared.length === 0) continue;
    if (final) {
      for (const file of shared) {
        out.push({
          file,
          other: n.id,
          message:
            `ownership: "${file}" claimed by "${node.id}" and "${n.id}" once this walk is written; ` +
            `two nodes may not both claim a file live: drop one of the claims.`,
        });
      }
      continue;
    }
    const kept = own !== null && revisionFor(n, own) ? new Set(expandClaims(activeClaims(nodeUnder(n, own)), root)) : null;
    for (const file of shared) {
      const head = `ownership: "${file}" claimed by "${node.id}" and "${n.id}", which claims it live; `;
      const tail =
        kept && !kept.has(file)
          ? `"${n.id}" revision "${own}" drops it: ship change "${own}" in one walk ` +
            `(update_node_status({ scope: "change", change: "${own}", new_status: "ship" })), which judges its members ` +
            `by their claims after the walk, or ship that revision first.`
          : `a node may not ship onto a file another node claims live: drop the claim, or first ship a revision of "${n.id}" that drops it.`;
      out.push({ file, other: n.id, message: head + tail });
    }
  }
  return out;
}

/**
 * The import and ownership rules on every member of `change` (`findImportViolationsForNode` and
 * `findOwnershipConflicts`, each member judged through its revision of the change, else in its own
 * view: a pre-ship member's change, else live),
 * in one pass: each view's ownership index and conflicts are computed once and filtered per member.
 * Keyed by member id.
 */
export function changeMemberViolations(
  graph: MindPlanGraph,
  root: string,
  members: MindPlanNode[],
  change: string
): Map<string, { imports: ImportViolation[]; ownership: string[] }> {
  const passes = new Map<string, RulePass>();
  const conflicts = new Map<string | null, OwnershipConflict[]>();
  const out = new Map<string, { imports: ImportViolation[]; ownership: string[] }>();
  for (const node of members) {
    const c = gateChange(node, revisionFor(node, change) ? change : undefined);
    let imports: ImportViolation[] = [];
    if (isPipelineNodeType(node.type)) {
      // A live pass depends only on the change a pre-ship member sees (`livePassFor`).
      const key = c === null ? `live\0${preShipChange(node) ?? ""}` : `change\0${c}`;
      let pass = passes.get(key);
      if (!pass) passes.set(key, (pass = c === null ? livePassFor(graph, root, node) : rulePass(graph, root, c)));
      const owner = inGraph(pass.graph, node);
      const files = expandClaims(activeClaims(owner), root);
      const known = loadKnownViolations(root);
      imports = withRecordHints(scanUnder(pass, root, owner, files, new Set(files), { known }), known);
    }
    const view = c ?? preShipChange(node);
    let pairs = conflicts.get(view);
    if (!pairs) conflicts.set(view, (pairs = viewConflicts(graph, root, view)));
    out.set(node.id, { imports, ownership: nodeConflictMessages(pairs, node) });
  }
  return out;
}

/**
 * Warnings (never Blocks) for a file claimed by different nodes in different changes, each through
 * an open revision (a file its node does not claim live) or as a pre-ship member of its change:
 * allowed while the changes stay separate, but whichever ships second must drop or take over the
 * claim.
 */
export function crossChangeClaimWarnings(graph: MindPlanGraph, root: string): string[] {
  const live = liveGraph(graph);
  const buckets = buildOwnershipIndex(live, root);
  type Claim = { id: string; change: string; label: string };
  const byFile = new Map<string, Claim[]>();
  const add = (file: string, c: Claim) => byFile.set(file, [...(byFile.get(file) ?? []), c]);
  for (const [file, claims] of buckets.revisions) {
    for (const c of claims) if (buckets.liveClaims.get(file) !== c.id) add(file, { ...c, label: `revision "${c.change}"` });
  }
  for (const n of live.nodes) {
    const own = preShipChange(n);
    if (own === null || n.state === "cancelled" || n.state === "deprecated") continue;
    for (const f of new Set(expandClaims(activeClaims(n), root))) add(f, { id: n.id, change: own, label: `change "${own}"` });
  }
  const out: string[] = [];
  for (const [file, fresh] of [...byFile].sort(([a], [b]) => a.localeCompare(b))) {
    for (let i = 0; i < fresh.length; i++) {
      for (let j = i + 1; j < fresh.length; j++) {
        const [x, y] = [fresh[i], fresh[j]];
        if (x.id === y.id || x.change === y.change) continue;
        out.push(
          `ownership: "${file}" is claimed by "${x.id}" (${x.label}) and "${y.id}" (${y.label}). ` +
            `Allowed while the changes are separate; whichever ships second must drop the claim or take it over.`
        );
      }
    }
  }
  return out;
}

/**
 * Ship-gate: the check's import and ownership rules on one node's files, in its view
 * (`gateChange(node, change)`; ownership in `ownershipView`). At "ship" the node's claims after
 * the ship are also judged against other shipped nodes' live claims (`shipOwnershipConflicts`;
 * inside a scoped walk, `walk` gives the nodes that walk ships by their claims after it).
 * Throws `Blocked:` with every violation and its fix.
 */
export function assertCheckCleanForNode(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  targetLabel: string,
  change?: string,
  walk?: WalkClaims
): void {
  if (!isPipelineNodeType(node.type)) return;
  const c = gateChange(node, change);
  const view = c === null ? node : nodeUnder(node, c);
  const ownership = findOwnershipConflicts(graph, root, node, c ?? undefined);
  if (targetLabel === "ship") {
    // A pair the node's own view already reports is not repeated.
    const said = new Set(ownership);
    for (const p of shipOwnershipConflicts(graph, root, node, c, walk)) {
      if (!said.has(`ownership: "${p.file}" claimed by "${node.id}" and "${p.other}".`)) ownership.push(p.message);
    }
  }
  const problems = [
    // At ship the import rule is judged in both directions (SPEC §5.2 Rule 5).
    ...findImportViolationsForNode(graph, root, node, c ?? undefined, { incoming: targetLabel === "ship" }).map((v) => v.message),
    ...ownership,
    ...missingTestMessages(view, root),
  ];
  if (problems.length === 0) return;
  const label = c !== null && revisionFor(node, c) && (node.open_revisions?.length ?? 0) > 1 ? `"${node.id}" revision "${c}"` : `"${node.id}"`;
  throw blocked(
    `Check failed for ${label} before "${targetLabel}" (${problems.length} violation(s)):\n` +
      problems.map((p) => `- ${p}`).join("\n")
  );
}

/** Ship gate for one open revision: the check's import, ownership, and linked-test rules under live plus `change`. */
export function assertCheckCleanForRevision(
  graph: MindPlanGraph,
  root: string,
  node: MindPlanNode,
  change: string,
  targetLabel: string,
  walk?: WalkClaims
): void {
  assertCheckCleanForNode(graph, root, node, targetLabel, change, walk);
}

// ---------------------------------------------------------------------------
// Linked tests
// ---------------------------------------------------------------------------

/** One `presence:` line per `tests` entry that matches nothing on disk, whatever the node's state. */
function missingTestMessages(node: MindPlanNode, root: string): string[] {
  return (node.tests ?? [])
    .filter((entry) => !claimEntryExists(entry, root))
    .map((entry) => `presence: "${node.id}" tests entry missing on disk: "${entry}".`);
}

// ---------------------------------------------------------------------------
// Owners among shipped nodes and slots being built (SPEC §1.4)
// ---------------------------------------------------------------------------

/** One owner of a file: the node, the change of the slot that claims it, and the changes that release a live claim. */
export type FileClaimant = { node: string; change: string | null; releasedBy: Set<string>; shipped: boolean };

/**
 * Every file's owners among shipped nodes and slots being built (`view` already holds no plans): a
 * shipped node's live claims (released under a change whose revision drops them), what its
 * revisions add, and a node being built before first ship.
 */
export function claimantsByFile(view: MindPlanGraph, root: string): Map<string, FileClaimant[]> {
  const out = new Map<string, FileClaimant[]>();
  const add = (file: string, c: FileClaimant) => out.set(file, [...(out.get(file) ?? []), c]);
  for (const node of view.nodes) {
    if (!isPipelineNodeType(node.type) || isInactiveNode(node)) continue;
    const live = new Set(expandClaims(node.implements, root));
    if (!node.shipped_at) {
      for (const f of live) add(f, { node: node.id, change: node.change ?? null, releasedBy: new Set(), shipped: false });
      continue;
    }
    const released = new Map<string, Set<string>>();
    for (const rev of node.open_revisions ?? []) {
      const revFiles = new Set(expandClaims(applyDelta(node.implements, rev.implements), root));
      for (const f of live) if (!revFiles.has(f)) released.set(f, new Set([...(released.get(f) ?? []), rev.change]));
      for (const f of revFiles) if (!live.has(f)) add(f, { node: node.id, change: rev.change, releasedBy: new Set(), shipped: false });
    }
    for (const f of live) add(f, { node: node.id, change: null, releasedBy: released.get(f) ?? new Set(), shipped: true });
  }
  return out;
}

/** The owners of one file once a live claim yields to the slots of the change that releases it. */
function effectiveOwners(list: FileClaimant[]): string[] {
  const others = (c: FileClaimant) => list.filter((o) => o.node !== c.node);
  return [
    ...new Set(
      list
        .filter((c) => {
          const rest = others(c);
          return !(c.change === null && rest.length > 0 && rest.every((o) => o.change !== null && c.releasedBy.has(o.change)));
        })
        .map((c) => c.node)
    ),
  ].sort();
}

/** Every file with more than one owner in `view` (plans already removed, `checkView`). */
export function exclusivityConflicts(view: MindPlanGraph, root: string): { file: string; owners: string[] }[] {
  const out: { file: string; owners: string[] }[] = [];
  for (const [file, list] of [...claimantsByFile(view, root).entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const owners = effectiveOwners(list);
    if (owners.length > 1) out.push({ file, owners });
  }
  return out;
}

/** True when the slot that starts (the node, or its revision of `change`) holds this claim of its node. */
function claimedBySlot(c: FileClaimant, change: string | null): boolean {
  if (change === null) return true;
  return c.shipped ? !c.releasedBy.has(change) : c.change === change;
}

/**
 * Start (SPEC §5.2 Rule 3): moving `nodeId` (its revision of `change`, or the node) to
 * `in-progress` must not claim a file a shipped node or another slot being built owns, unless a
 * revision of the same change that is being built, or starts in the same call, releases it.
 * Only a file the starting slot claims counts: a revision does not claim what it releases, so the
 * revision that hands a file to a node an earlier step of the same walk shipped still starts.
 * `view` is `checkView(graph, [the ids the call moves])` with the slot already in progress.
 */
export function assertStartable(view: MindPlanGraph, root: string, nodeId: string, change: string | null = null): void {
  const clashes: { file: string; owners: string[] }[] = [];
  for (const [file, list] of [...claimantsByFile(view, root).entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!list.some((c) => c.node === nodeId && claimedBySlot(c, change))) continue;
    const owners = effectiveOwners(list);
    if (owners.length > 1 && owners.includes(nodeId)) clashes.push({ file, owners });
  }
  if (clashes.length === 0) return;
  const shown = clashes.slice(0, 5).map((c) => `"${c.file}" (also ${c.owners.filter((o) => o !== nodeId).map((o) => `"${o}"`).join(", ")})`);
  throw blocked(
    `Start: "${nodeId}" claims files another owner holds: ${shown.join(", ")}${clashes.length > 5 ? `, +${clashes.length - 5} more` : ""}. ` +
      `Drop the claim, or release it in a revision of the same change first.`
  );
}

/**
 * A claim write's conflicts (SPEC §1.4): the files of `files` that a shipped node claims (unless a
 * revision of `change` releases it) or another slot of the same change claims. Plans of different
 * changes may overlap; the second to start is refused by `assertStartable`.
 */
export function claimConflicts(
  graph: MindPlanGraph,
  root: string,
  nodeId: string,
  files: string[],
  change: string | null
): { file: string; owner: string }[] {
  const byFile = claimantsByFile(graph, root);
  const out: { file: string; owner: string }[] = [];
  for (const f of files) {
    for (const c of byFile.get(f) ?? []) {
      if (c.node === nodeId) continue;
      const shippedClash = c.shipped && !(change !== null && c.releasedBy.has(change));
      const sameChange = !c.shipped && change !== null && c.change === change;
      if (shippedClash || sameChange) {
        out.push({ file: f, owner: c.node });
        break;
      }
    }
  }
  return out;
}
