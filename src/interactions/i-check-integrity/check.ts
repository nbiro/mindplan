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
} from "../../foundations/f-compiler-rules/integrity.js";
import { checkView } from "../../foundations/f-compiler-rules/rules.js";
import { createDecisionContext, decisionWarnings } from "../../foundations/f-compiler-rules/decisions.js";
import { buildOwnershipIndex, claimantsOf, type OwnershipBuckets } from "../../foundations/f-source-index/ownership.js";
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

/** Coverage (SPEC §8.2): every universe file has an owner that is shipped or being built. */
function checkCoverage(
  graph: MindPlanGraph,
  buckets: OwnershipBuckets,
  root: string,
  universe: string[],
  failures: string[]
): void {
  const fixCtx = createCoverageFixContext(root);
  const plans = graph.nodes.filter(
    (n) => isPipelineNodeType(n.type) && !n.shipped_at && (n.state === "draft" || n.state === "ready")
  );
  for (const file of universe) {
    if (claimantsOf(buckets, file).length > 0) continue;
    if (buckets.retired.has(file)) continue; // the leftovers rule reports it
    const plan = plans.find((n) => (n.implements ?? []).some((c) => claimCoversPath(c, file)));
    if (plan) {
      fail(
        failures,
        `Coverage: "${file}" is claimed only by "${plan.id}", which is ${plan.state}: a plan owns nothing. Start it: move it to ` +
          `${plan.state === "draft" ? "ready, then " : ""}in-progress (update_node_status({ node_id: "${plan.id}", new_status: ` +
          `"${plan.state === "draft" ? "ready" : "in-progress"}" })).`
      );
      continue;
    }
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
    fail(failures, `Coverage: "${file}" is in the source universe and has no owner that is shipped or being built.${hint}`);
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

/** Leftovers (SPEC §8.2): a retired node still claims a file on disk that no active node owns. */
function checkLeftovers(graph: MindPlanGraph, buckets: OwnershipBuckets, root: string, failures: string[]): void {
  for (const node of graph.nodes) {
    if (!isPipelineNodeType(node.type) || (node.state !== "cancelled" && node.state !== "deprecated")) continue;
    for (const f of expandClaims(node.implements, root)) {
      if (!fs.existsSync(path.join(root, ...f.split("/")))) continue;
      if (claimantsOf(buckets, f).some((c) => c.id !== node.id)) continue;
      fail(failures, `Leftovers: retired "${node.id}" still claims "${f}", which exists on disk. Delete the file or claim it on an active node.`);
    }
  }
}

/** Imports (SPEC §1.6): every claimed file of a shipped node or slot being built. */
function checkImports(view: MindPlanGraph, buckets: OwnershipBuckets, root: string, universe: string[], failures: string[]): void {
  const scanned = [
    ...new Set([...universe, ...buckets.live.keys(), ...buckets.next.keys(), ...buckets.released.keys(), ...buckets.revisions.keys()]),
  ].sort((a, b) => a.localeCompare(b));
  for (const v of findAllImportViolations(view, buckets, root, scanned)) fail(failures, v.message.replace(/^imports:/, "Imports:"));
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
    const universe = listUniverseFiles(root);
    checkExclusivity(view, root, failures);
    checkCoverage(graph, buckets, root, universe, failures);
    checkPresence(view, root, failures);
    checkLeftovers(graph, buckets, root, failures);
    checkImports(view, buckets, root, universe, failures);
    const rules = ruleCheckFindings(graph, root, loadProjectBrief().rules, config);
    for (const f of rules.failures) fail(failures, f);
    info.push(...rules.info);
    if (base) {
      info.push(`base: compared with ${base.label}${base.mergeBase ? "" : " (working tree only)"}`);
      const changed = changedAgainstBase(root, base);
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
