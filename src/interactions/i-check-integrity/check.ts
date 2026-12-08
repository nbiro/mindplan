/**
 * The check (SPEC §8): one integrity check that holds the graph and the code together. `run_check`,
 * `mindplan-mcp check`, the stop hook, and the push guard all run it, and it has no modes. Plans
 * are invisible to it (`checkView`): only shipped nodes and slots being built are judged.
 */

import * as fs from "fs";
import * as path from "path";
import type { MindPlanGraph, MindPlanNode } from "../../foundations/f-domain-model/types.js";
import { isInactiveNode, isPipelineNodeType } from "../../foundations/f-domain-model/types.js";
import {
  coverageFix,
  createCoverageFixContext,
  exclusivityConflicts,
  findAllImportViolations,
  formatCoverageFix,
  probableOwner,
  routeFamilySplits,
  type ImportViolation,
  type KnownHit,
} from "../../foundations/f-compiler-rules/integrity.js";
import { baseCommit, type BaseCommit } from "../../foundations/f-baselines/base.js";
import { claimable, folderOf, unmappedView, type UnmappedView } from "../../foundations/f-baselines/unmapped.js";
import { knownViolations, type KnownViolations } from "../../foundations/f-baselines/violations.js";
import { checkView } from "../../foundations/f-compiler-rules/rules.js";
import { createDecisionContext, decisionWarnings } from "../../foundations/f-compiler-rules/decisions.js";
import { buildOwnershipIndex, claimantsOf, exclusiveOwner, type OwnershipBuckets } from "../../foundations/f-source-index/ownership.js";
import { claimCoversPath, claimEntryExists, expandClaims } from "../../foundations/f-source-index/claims.js";
import { applyDelta } from "../../foundations/f-revision-model/index.js";
import { listUniverseFiles } from "../../foundations/f-source-index/universe.js";
import { withRoot } from "../../foundations/f-source-index/root-scope.js";
import { changedAgainstBase, fileAt, resolveCheckBase, type CheckBase } from "../../foundations/f-source-index/git.js";
import {
  drainRemovedLegacyFiles,
  loadGraph,
  loadProjectConfig,
  markdownRelativePath,
  projectRoot,
  splitContext,
  type MindPlanProjectConfig,
} from "../../foundations/f-territory-store/store.js";
import { logFolderPrefix } from "../../foundations/f-territory-store/log.js";
import { graphStatus } from "../../foundations/f-graph-migrations/status.js";
import { graphFileFindings } from "./graph-files.js";
import { ruleCheckFindings } from "./rule-checks.js";
import { loadProjectBrief } from "../../foundations/f-territory-store/project.js";

export interface CheckOptions {
  /** The branch to compare with; default per SPEC §8.3. */
  base?: string;
  /** Project root to check (the CLI's --root, tests). */
  cwd?: string;
}

export interface CheckResult {
  ok: boolean;
  /** The branch the check compared with, or null outside git. */
  base: string | null;
  failures: string[];
  warnings: string[];
  info: string[];
  /** The linked tests of every node whose claimed files changed against the base. */
  tests: string[];
}

function fail(failures: string[], message: string): void {
  const line = message.startsWith("Blocked:") ? message : `Blocked: ${message}`;
  if (!failures.includes(line)) failures.push(line);
}



/** Exclusivity (SPEC §1.4): a file has at most one owner among shipped nodes and slots being built. */
function checkExclusivity(view: MindPlanGraph, root: string, failures: string[]): void {
  for (const { file, owners } of exclusivityConflicts(view, root)) {
    fail(failures, `Exclusivity: "${file}" has more than one owner: ${owners.map((id) => `"${id}"`).join(", ")}.`);
  }
}

/** Whether `owner` claims an exact file directly in `file`'s folder. */
function claimsFolderOf(owner: MindPlanNode, file: string): boolean {
  const folder = path.posix.dirname(file);
  const claims = [...(owner.implements ?? []), ...(owner.open_revisions ?? []).flatMap((r) => r.implements.add)];
  return claims.some((c) => !c.endsWith("/") && !/[*?]/.test(c) && path.posix.dirname(c) === folder);
}

/** Past this many uncovered files that could be recorded as unmapped, Coverage reports those by folder (SPEC §8.2). */
const COVERAGE_FILES_LISTED = 20;
/** At most this many folder lines; the rest are counted in one line. */
const COVERAGE_FOLDERS_LISTED = 20;

const RECORD_UNMAPPED = 'patch_project({ unmapped: "record" })';
const MAP_SKILL = 'get_spec({ topic: "skill:map-existing-code" })';

/** How to start the plan that alone claims a file. */
function startPlanFix(plan: MindPlanNode): string {
  const draft = plan.state === "draft";
  return (
    `Start it: move it to ${draft ? "ready, then " : ""}in-progress ` +
    `(update_node_status({ node_id: "${plan.id}", new_status: "${draft ? "ready" : "in-progress"}" })).`
  );
}

const quoted = (files: string[], shown: number): string => files.slice(0, shown).map((f) => `"${f}"`).join(", ");

/**
 * Coverage for a repository that had code before its graph (SPEC §8.2): the uncovered files that
 * could be recorded as unmapped are one finding, not one per file. They are reported with one lead
 * line (the counts and the way in) and one line per folder, so the reply stays readable where a
 * line per file would not be. Every other uncovered file keeps a line of its own.
 */
function coverageGroups(recordable: string[], uncovered: number, base: BaseCommit, failures: string[]): void {
  const others = uncovered - recordable.length;
  fail(
    failures,
    `Coverage: ${uncovered} files in the source universe have no owner that is shipped or being built. ` +
      `${recordable.length} of them ${base.ref === null ? "can be recorded as unmapped" : `already exist on ${base.label}`}: in a repository that had code ` +
      `before its graph, record them as unmapped with ${RECORD_UNMAPPED} and map them step by step (${MAP_SKILL}).` +
      (others > 0 ? ` The other ${others} each have a line below.` : "")
  );
  const byFolder = new Map<string, string[]>();
  for (const f of recordable) byFolder.set(folderOf(f, 2), [...(byFolder.get(folderOf(f, 2)) ?? []), f]);
  const folders = [...byFolder].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [folder, files] of folders.slice(0, COVERAGE_FOLDERS_LISTED)) {
    fail(failures, `Coverage: ${files.length} file(s) under "${folder}" have no owner (first: ${quoted(files, 3)}).`);
  }
  const rest = folders.slice(COVERAGE_FOLDERS_LISTED);
  if (rest.length > 0) {
    fail(failures, `Coverage: +${rest.length} more folder(s) holding ${rest.reduce((n, [, files]) => n + files.length, 0)} file(s) with no owner.`);
  }
}

/**
 * Coverage (SPEC §8.2): every universe file has an owner that is shipped or being built, or is an
 * accepted unmapped file (SPEC §1.8).
 */
function checkCoverage(
  graph: MindPlanGraph,
  buckets: OwnershipBuckets,
  root: string,
  universe: string[],
  unmapped: UnmappedView,
  base: BaseCommit,
  failures: string[]
): void {
  const fixCtx = createCoverageFixContext(root);
  const plans = graph.nodes.filter(
    (n) => isPipelineNodeType(n.type) && !n.shipped_at && (n.state === "draft" || n.state === "ready")
  );
  const uncovered: { file: string; plan: MindPlanNode | null }[] = [];
  for (const file of universe) {
    if (claimantsOf(buckets, file).length > 0) continue;
    if (buckets.retired.has(file) && !unmapped.accepts(file)) continue; // the leftovers rule reports it
    if (unmapped.accepts(file)) continue;
    uncovered.push({ file, plan: plans.find((n) => (n.implements ?? []).some((c) => claimCoversPath(c, file))) ?? null });
  }
  // Files that predate the branch and are not listed could be recorded as unmapped: many of them are reported by folder.
  const recordable = uncovered.filter((u) => !u.plan && !unmapped.listed.has(u.file) && unmapped.refusal(u.file) === null).map((u) => u.file);
  const grouped = new Set(recordable.length > COVERAGE_FILES_LISTED ? recordable : []);
  if (grouped.size > 0) coverageGroups(recordable, uncovered.length, base, failures);
  for (const { file, plan } of uncovered) {
    if (grouped.has(file)) continue;
    if (plan) {
      fail(failures, `Coverage: "${file}" is claimed only by "${plan.id}", which is ${plan.state}: a plan owns nothing. ${startPlanFix(plan)}`);
      continue;
    }
    // What the unmapped list says about the file (SPEC §1.8): listed but not accepted, or recordable.
    const refusal = unmapped.refusal(file);
    const baseName = base.label || "the base branch";
    const listedNote = !unmapped.listed.has(file)
      ? ""
      : refusal === "added"
        ? ` It is listed as unmapped, but the branch added it: only a file ${baseName} already had unmapped can be listed.`
        : ` It is listed as unmapped, but ${baseName} did not list it: only a file ${baseName} already had unmapped can be listed.`;
    const recordHint =
      refusal === null && !unmapped.listed.has(file) ? ` If this code predates the graph, record it as unmapped: ${RECORD_UNMAPPED}.` : "";
    const nearest = probableOwner(graph, file);
    const folderOwner =
      nearest && claimsFolderOf(nearest, file)
        ? nearest
        : graph.nodes.find((n) => isPipelineNodeType(n.type) && !isInactiveNode(n) && claimsFolderOf(n, file)) ?? null;
    const owner = folderOwner ?? nearest;
    const claimFix = owner ? formatCoverageFix(coverageFix(graph, root, owner, file, fixCtx)) : "";
    const hint = folderOwner
      ? ` Probable owner by path: "${folderOwner.id}". ${claimFix}`
      : ` No node has a file in its folder. A new behavior is a new node: create_node({ id, type, title, description, edges }), ` +
        `then set_implementation_files({ node_id, add: ["${file}"] }).` +
        (owner ? ` If it extends "${owner.id}" instead: ${claimFix}` : "");
    fail(failures, `Coverage: "${file}" is in the source universe and has no owner that is shipped or being built.${listedNote}${hint}${recordHint}`);
  }
}

/** Presence (SPEC §8.2): a shipped node's claims and linked tests exist on disk. */
function checkPresence(view: MindPlanGraph, root: string, failures: string[]): void {
  for (const node of view.nodes) {
    if (!isPipelineNodeType(node.type) || !node.shipped_at || isInactiveNode(node)) continue;
    const kept = new Set<string>();
    for (const rev of node.open_revisions ?? []) for (const e of applyDelta(node.implements, rev.implements)) kept.add(e);
    const releasedEntries = new Set(
      (node.open_revisions ?? []).length > 0 ? (node.implements ?? []).filter((e) => !kept.has(e)) : []
    );
    for (const entry of node.implements ?? []) {
      if (releasedEntries.has(entry)) continue;
      if (!claimEntryExists(entry, root)) fail(failures, `Presence: "${node.id}" claims "${entry}", which is missing on disk.`);
    }
    for (const entry of node.tests ?? []) {
      if (!claimEntryExists(entry, root)) fail(failures, `Presence: "${node.id}" links test "${entry}", which matches no file.`);
    }
  }
}

/**
 * Leftovers (SPEC §8.2): a retired node still claims a file on disk that no active node owns and
 * that is not an accepted unmapped file (a cancelled mapping plan leaves its files unmapped).
 */
function checkLeftovers(graph: MindPlanGraph, buckets: OwnershipBuckets, root: string, unmapped: UnmappedView, failures: string[]): void {
  for (const node of graph.nodes) {
    if (!isPipelineNodeType(node.type) || (node.state !== "cancelled" && node.state !== "deprecated")) continue;
    for (const f of expandClaims(node.implements, root)) {
      if (!fs.existsSync(path.join(root, ...f.split("/")))) continue;
      if (claimantsOf(buckets, f).some((c) => c.id !== node.id)) continue;
      if (unmapped.accepts(f)) continue;
      fail(failures, `Leftovers: retired "${node.id}" still claims "${f}", which exists on disk. Delete the file or claim it on an active node.`);
    }
  }
}

/**
 * Imports (SPEC §1.6): every claimed file of a shipped node or slot being built. An accepted known
 * violation (SPEC §1.8) is not a failure: it comes back in `hits`.
 */
function checkImports(
  view: MindPlanGraph,
  buckets: OwnershipBuckets,
  root: string,
  universe: string[],
  known: KnownViolations,
  failures: string[]
): { violations: ImportViolation[]; hits: KnownHit[] } {
  const scanned = [
    ...new Set([...universe, ...buckets.live.keys(), ...buckets.next.keys(), ...buckets.released.keys(), ...buckets.revisions.keys()]),
  ].sort((a, b) => a.localeCompare(b));
  const found: KnownHit[] = [];
  const violations = findAllImportViolations(view, buckets, root, scanned, { known, hits: found });
  for (const v of violations) fail(failures, v.message.replace(/^imports:/, "Imports:"));
  // One file may be judged in several views: each tolerated import counts once.
  const hits = [...new Map(found.map((h) => [`${h.file}\0${h.imports}`, h])).values()];
  return { violations, hits };
}

/** Up to five quoted entries, then the count of the rest. */
function someOf(entries: string[]): string {
  return entries.slice(0, 5).map((e) => `"${e}"`).join(", ") + (entries.length > 5 ? `, +${entries.length - 5} more` : "");
}

/**
 * What the two lists for code that predates the graph add to the check's output (SPEC §1.8, §8.3):
 * how much is unmapped and how many violations are known (info), and what the branch should look
 * at: unmapped files and files with a known violation that it changed, and listed violations the
 * code no longer has (warnings).
 */
function baselineNotes(args: {
  buckets: OwnershipBuckets;
  universe: string[];
  unmapped: UnmappedView;
  known: KnownViolations;
  violations: ImportViolation[];
  hits: KnownHit[];
  base: BaseCommit;
  changed: string[] | null;
}): { info: string[]; warnings: string[] } {
  const { buckets, universe, unmapped, known, violations, hits, base, changed } = args;
  const info: string[] = [];
  const warnings: string[] = [];
  const unmappedNow = universe.filter((f) => unmapped.accepts(f) && claimantsOf(buckets, f).length === 0);
  if (unmappedNow.length > 0) info.push(`unmapped: ${unmappedNow.length} of ${universe.length} source files have no node yet`);
  if (hits.length > 0) {
    const kinds = new Map<string, number>();
    for (const h of hits) kinds.set(`${h.from_type} imports ${h.to_type}`, (kinds.get(`${h.from_type} imports ${h.to_type}`) ?? 0) + 1);
    const byKind = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([kind, n]) => `${kind}: ${n}`);
    info.push(`violations: ${hits.length} known (${byKind.join("; ")})`);
  }
  if ((unmapped.exists || known.exists) && base.ref === null) {
    info.push("unmapped files and known violations: not measured against a base commit (no git history to compare with)");
  }
  const changedSet = new Set(changed ?? []);
  if (changedSet.size > 0) {
    const touched = unmappedNow.filter((f) => changedSet.has(f));
    if (touched.length > 0) {
      warnings.push(
        `unmapped: ${touched.length} unmapped file(s) changed against ${base.label}: ${someOf(touched)}. If you changed what they do, map them first: ${MAP_SKILL}.`
      );
    }
    const withViolation = [...new Set(hits.map((h) => h.file))].filter((f) => changedSet.has(f)).sort();
    if (withViolation.length > 0) {
      warnings.push(
        `violations: ${withViolation.length} file(s) changed against ${base.label} have a known violation: ${someOf(withViolation)}. Close it while you are there: ${MAP_SKILL}.`
      );
    }
  }
  // A listed import both of whose files have owners, that is neither tolerated nor failing, no longer breaks a rule.
  const live = new Set([...hits, ...violations].map((v) => `${v.file}\0${v.imports}`));
  const stale = known.pairs.filter(
    (p) => !live.has(`${p.file}\0${p.imports}`) && claimantsOf(buckets, p.file).length > 0 && claimantsOf(buckets, p.imports).length > 0
  );
  if (stale.length > 0) {
    const owner = exclusiveOwner(buckets, stale[0].file) ?? claimantsOf(buckets, stale[0].file)[0].id;
    warnings.push(
      `violations: ${stale.length} listed import(s) no longer break a rule: ${someOf(stale.map((p) => `${p.file} -> ${p.imports}`))}. ` +
        `Drop them: set_implementation_files({ node_id: "${owner}", known_violations: "record" }).`
    );
  }
  return { info, warnings };
}

/** A node's title, description, and body (rules excluded) in one comparable string, or null when unreadable. */
function nodeText(raw: string | null): string | null {
  if (raw === null) return null;
  const split = splitContext(raw);
  if (!split) return null;
  const scalar = (key: string) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(split.frontmatter)?.[1]?.trim() ?? "";
  const body = split.body.replace(/^## Rules\s*$[\s\S]*?(?=^## |(?![\s\S]))/m, "").replace(/\r\n/g, "\n").trim();
  return JSON.stringify([scalar("title"), scalar("description"), body]);
}

/**
 * Changed files (SPEC §8.2): every shipped node whose claimed files changed against the base records
 * it: a text fix, a revision being built, a log entry added or changed on the branch (a shipped
 * revision or a confirmation), or a Bug changed on the branch that affects it.
 */
function checkChangedFiles(
  graph: MindPlanGraph,
  root: string,
  base: CheckBase,
  changed: string[],
  failures: string[]
): void {
  const changedSet = new Set(changed);
  const fixedByBug = new Set(
    graph.nodes
      .filter((n) => n.type === "Bug" && changedSet.has(markdownRelativePath(n, "current")))
      .flatMap((n) => n.affects ?? [])
  );
  for (const node of graph.nodes) {
    if (!isPipelineNodeType(node.type) || !node.shipped_at || isInactiveNode(node)) continue;
    const files = changed.filter((rel) => (node.implements ?? []).some((c) => claimCoversPath(c, rel)));
    if (files.length === 0) continue;
    if (fixedByBug.has(node.id)) continue;
    if ((node.open_revisions ?? []).some((r) => r.state === "in-progress" && r.live_changed.length === 0)) continue;
    const logPrefix = logFolderPrefix(node);
    if (changed.some((p) => p.startsWith(logPrefix))) continue;
    const live = markdownRelativePath(node, "current");
    if (changedSet.has(live)) {
      const baseRaw = fileAt(root, base.mergeBase ?? "HEAD", live);
      // First shipped on this branch: the ship itself records the files.
      if (baseRaw === null || !/^shipped_at:/m.test(splitContext(baseRaw)?.frontmatter ?? "")) continue;
      const now = nodeText(fs.existsSync(path.join(root, ...live.split("/"))) ? fs.readFileSync(path.join(root, ...live.split("/")), "utf-8") : null);
      const before = nodeText(baseRaw);
      if (before === null || now !== before) continue;
    }
    const shown = files.slice(0, 5).map((f) => `"${f}"`).join(", ") + (files.length > 5 ? `, +${files.length - 5} more` : "");
    fail(
      failures,
      `Changed files: "${node.id}" (${node.type}): ${shown} changed against ${base.label} and the node records nothing. ` +
        `If its behavior changed: open_next({ node_id: "${node.id}", change }). ` +
        `If it did not: patch_node_territory({ node_id: "${node.id}", confirm: { change, note } }).`
    );
  }
}

/** Warnings (SPEC §8.3): decision gaps and untested slots being built, and split route families. */
function collectWarnings(view: MindPlanGraph, buckets: OwnershipBuckets, root: string, universe: string[]): string[] {
  const warnings: string[] = [];
  const ctx = createDecisionContext(root);
  for (const node of view.nodes) {
    if (!isPipelineNodeType(node.type) || isInactiveNode(node)) continue;
    const building = node.shipped_at ? (node.open_revisions ?? []).map((r) => r.change) : node.state === "in-progress" ? [null] : [];
    for (const change of building) {
      for (const w of decisionWarnings(view, node, ctx, change)) if (!warnings.includes(w)) warnings.push(w);
      const tests = change === null ? node.tests ?? [] : applyDelta(node.tests, node.open_revisions!.find((r) => r.change === change)!.tests);
      if (tests.length === 0) {
        warnings.push(
          `tests: "${node.id}"${change ? ` (revision "${change}")` : ""} is being built with no linked tests; link them with set_implementation_files({ node_id: "${node.id}", tests_add: [...] }).`
        );
      }
    }
  }
  warnings.push(...routeFamilySplits(view, buckets, universe));
  return warnings;
}

function integrityCheckInScope(options: CheckOptions): CheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];
  const root = projectRoot();
  const result = (base: string | null, tests: string[] = []): CheckResult => {
    drainRemovedLegacyFiles();
    return { ok: failures.length === 0, base, failures, warnings, info, tests };
  };

  if (process.env.MINDPLAN_VERSION_GATE !== "off") {
    const status = graphStatus();
    if (status.state !== "current") {
      fail(failures, `Blocked: Version — ${status.warning}`);
      return result(null);
    }
  }
  for (const f of graphFileFindings(root, { skipVersion: true })) fail(failures, f);

  let graph: MindPlanGraph;
  let config: MindPlanProjectConfig;
  try {
    config = loadProjectConfig(root);
    graph = loadGraph();
  } catch (err) {
    fail(failures, `Graph: the graph does not load: ${err instanceof Error ? err.message : String(err)}`);
    return result(null);
  }

  let base: CheckBase | null = null;
  try {
    base = resolveCheckBase(root, options.base, config.base);
  } catch (err) {
    fail(failures, err instanceof Error ? err.message : String(err));
  }
  const tests = new Set<string>();
  try {
    const view = checkView(graph);
    const buckets = buildOwnershipIndex(view, root);
    const universe = claimable(listUniverseFiles(root));
    // The two lists for code that predates the graph, measured against the base commit (SPEC §1.8).
    const baseAt = baseCommit(root, base);
    const unmapped = unmappedView(baseAt, root);
    const known = knownViolations(baseAt, root);
    checkExclusivity(view, root, failures);
    checkCoverage(graph, buckets, root, universe, unmapped, baseAt, failures);
    checkPresence(view, root, failures);
    checkLeftovers(graph, buckets, root, unmapped, failures);
    const imports = checkImports(view, buckets, root, universe, known, failures);
    const rules = ruleCheckFindings(graph, root, loadProjectBrief().rules, config);
    for (const f of rules.failures) fail(failures, f);
    info.push(...rules.info);
    const changed = base ? changedAgainstBase(root, base) : null;
    if (base && changed) {
      info.push(`base: compared with ${base.label}${base.mergeBase ? "" : " (working tree only)"}`);
      checkChangedFiles(graph, root, base, changed, failures);
      for (const node of graph.nodes) {
        if (!isPipelineNodeType(node.type) || isInactiveNode(node)) continue;
        const claims = [...(node.implements ?? []), ...(node.open_revisions ?? []).flatMap((r) => r.implements.add)];
        if (!changed.some((rel) => claims.some((c) => claimCoversPath(c, rel)))) continue;
        for (const t of expandClaims(node.tests, root)) tests.add(t);
      }
    } else if (!failures.some((f) => f.includes("could not resolve git base"))) {
      info.push("changed files: not checked (not a git checkout)");
    }
    warnings.push(...collectWarnings(view, buckets, root, universe));
    const notes = baselineNotes({ buckets, universe, unmapped, known, violations: imports.violations, hits: imports.hits, base: baseAt, changed });
    info.push(...notes.info);
    warnings.push(...notes.warnings);
  } catch (err) {
    fail(failures, err instanceof Error ? err.message : String(err));
  }
  return result(base?.label ?? null, [...tests].sort((a, b) => a.localeCompare(b)));
}

export function runIntegrityCheck(options: CheckOptions = {}): CheckResult {
  return withRoot(options.cwd, () => integrityCheckInScope(options), { memoGraph: true });
}

/** The text `mindplan-mcp check` prints: `ok` or one `Blocked:` line per failure, then warnings and info. */
export function renderCheckOutput(result: CheckResult): string {
  const lines = result.ok ? ["mindplan-mcp check: ok"] : [...result.failures];
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  for (const line of result.info) lines.push(`Info: ${line}`);
  if (result.tests.length) lines.push(`Info: tests: ${result.tests.join(" ")}`);
  return lines.join("\n");
}

/** `run_check` MCP handler (SPEC §9.3). */
export function runCheckHandler(args: { base?: string } = {}): Record<string, unknown> {
  const r = runIntegrityCheck({ base: args.base });
  return { ok: r.ok, base: r.base, failures: r.failures, warnings: r.warnings, info: r.info, tests: r.tests };
}
