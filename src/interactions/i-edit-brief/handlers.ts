/**
 * Edit the project brief and config — owned by i-edit-brief: `patch_project` (SPEC §9.4): the
 * product description, the project rules (add, remove, or replace), and config settings.
 */

import {
  loadGraph,
  loadProjectConfig,
  projectRoot,
  validateConfig,
  writeProjectConfig,
  type MindPlanProjectConfig,
} from "../../foundations/f-territory-store/store.js";
import { PROJECT_RELATIVE_PATH, loadProjectBrief, writeProjectBrief } from "../../foundations/f-territory-store/project.js";
import { blocked, checkView } from "../../foundations/f-compiler-rules/rules.js";
import { shippedOwnedFiles } from "../../foundations/f-compiler-rules/integrity.js";
import { buildOwnershipIndex, claimantsOf } from "../../foundations/f-source-index/ownership.js";
import { listUniverseFiles } from "../../foundations/f-source-index/universe.js";
import { baseCommit } from "../../foundations/f-baselines/base.js";
import { claimable, recordUnmapped } from "../../foundations/f-baselines/unmapped.js";
import { rulesVersion } from "../../foundations/f-plan-views/views.js";
import { ruleCheckProblems } from "../../foundations/f-graph-search/rule-checks.js";
import * as path from "path";
import {
  changedFiles,
  projectRulesPush,
} from "../../foundations/f-plan-writes/writes.js";

export function patchProjectDescription(args: {
  description: string;
}): Record<string, unknown> {
  if (args.description === undefined) {
    throw blocked("patch_project_description requires description.");
  }
  const result = writeProjectBrief({ description: args.description });
  // The caller wrote the description and holds the rules: neither is echoed back.
  return {
    path: result.path,
    changed_files: changedFiles([PROJECT_RELATIVE_PATH]),
  };
}

/** One rule: a top-level bullet with its continuation lines, or the loose text before the first bullet. */
function splitRules(text: string): string[][] {
  const entries: string[][] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^[-*] /.test(line) || entries.length === 0) entries.push([line]);
    else entries[entries.length - 1].push(line);
  }
  return entries.filter((e) => e.some((l) => l.trim() !== ""));
}

/** The text a rule is matched by: its lines joined, bullet marker dropped. */
function ruleKey(entry: string[]): string {
  return entry
    .map((l) => l.trim())
    .join(" ")
    .replace(/^[-*] /, "")
    .trim();
}

function ruleBullet(text: string): string[] {
  const [first, ...rest] = text.trim().replace(/^[-*] /, "").split("\n");
  return [`- ${first}`, ...rest.map((l) => (l.trim() === "" ? "" : `  ${l.trim()}`))];
}

export function patchProjectRules(args: {
  rules?: string;
  add?: string[];
  remove?: string[];
}): Record<string, unknown> {
  const { rules, add, remove } = args;
  if (rules === undefined && add === undefined && remove === undefined) {
    throw blocked("patch_project rules needs replace (the whole text), or add / remove (single rules).");
  }
  if (rules !== undefined && (add !== undefined || remove !== undefined)) {
    throw blocked("patch_project rules.replace replaces the whole text; do not combine it with add or remove.");
  }
  let next = rules;
  const added: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];
  if (next === undefined) {
    let entries = splitRules(loadProjectBrief().rules);
    for (const raw of remove ?? []) {
      const want = ruleKey([raw]);
      if (want === "") throw blocked("patch_project rules remove entries must not be empty.");
      const exact = entries.filter((e) => ruleKey(e) === want);
      const hits = exact.length > 0 ? exact : entries.filter((e) => ruleKey(e).includes(want));
      if (hits.length === 0) {
        throw blocked(`patch_project rules.remove: no rule matches "${want}". Current rules: call get_project.`);
      }
      if (hits.length > 1) {
        throw blocked(`patch_project rules remove: "${want}" matches ${hits.length} rules; pass the full rule text.`);
      }
      entries = entries.filter((e) => e !== hits[0]);
      removed.push(ruleKey(hits[0]));
    }
    const have = new Set(entries.map(ruleKey));
    for (const raw of add ?? []) {
      const key = ruleKey([raw]);
      if (key === "") throw blocked("patch_project rules add entries must not be empty.");
      if (have.has(key)) {
        skipped.push(key);
        continue;
      }
      have.add(key);
      entries.push(ruleBullet(raw));
      added.push(key);
    }
    next = entries.map((e) => e.join("\n").replace(/\s+$/, "")).join("\n");
  }
  const problems = ruleCheckProblems(next);
  if (problems.length > 0) {
    throw blocked(`patch_project rules: invalid check: line(s), nothing written. ${problems.join("; ")}.`);
  }
  const result = writeProjectBrief({ rules: next });
  // The author holds the text it just wrote: count it as served, so its own next write is not Blocked: Rules.
  projectRulesPush();
  // A confirmation, not the brief: the caller holds what it sent; get_rules returns the whole text.
  return {
    path: result.path,
    rules_version: rulesVersion(result.rules),
    count: splitRules(result.rules).length,
    ...(rules === undefined ? { added, removed } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
    changed_files: changedFiles([PROJECT_RELATIVE_PATH]),
  };
}

/** The merged config a patch asks for, validated (throws before anything is written). */
function nextConfig(args: MindPlanProjectConfigPatch): MindPlanProjectConfig {
  const current = loadProjectConfig();
  const merged = <T extends object>(stored: T | undefined, passed: T | undefined): Partial<T> => ({
    ...(stored ?? {}),
    ...Object.fromEntries(Object.entries(passed ?? {}).filter(([, v]) => v !== undefined)),
  });
  const decisions = merged(current.decisions, args.decisions);
  const shape = merged(current.shape, args.shape);
  const ruleChecks = merged(current.rule_checks, args.rule_checks);
  const next = {
    sources: args.sources ?? current.sources,
    exclude: args.exclude ?? current.exclude,
    ...((args.base ?? current.base)?.length ? { base: args.base ?? current.base } : {}),
    ...(Object.keys(decisions).length > 0 ? { decisions } : {}),
    ...(Object.keys(shape).length > 0 ? { shape } : {}),
    ...(Object.keys(ruleChecks).length > 0 ? { rule_checks: ruleChecks } : {}),
  };
  return validateConfig(next);
}

type MindPlanProjectConfigPatch = {
  sources?: string[];
  exclude?: string[];
  base?: string[];
  decisions?: { blast_radius?: number; schema_files?: string[] };
  shape?: { body_budget?: number };
  rule_checks?: { commands?: "off" | "local" | "always" };
};

/**
 * patch_project unmapped: "record" (SPEC §1.8, §9.4): rewrites the unmapped list from the files as
 * they stand: every source file with no shipped owner that the base commit accepts. Returns the
 * reply's `unmapped` block and the list's path when its content changed.
 */
function recordUnmappedFiles(): { reply: Record<string, unknown>; changed: string | null } {
  const root = projectRoot();
  const graph = loadGraph();
  const buckets = buildOwnershipIndex(checkView(graph), root);
  const universe = claimable(listUniverseFiles(root));
  const owned = new Set(universe.filter((f) => claimantsOf(buckets, f).length > 0));
  const { changed, ...reply } = recordUnmapped({
    base: baseCommit(root),
    universe,
    shippedOwned: shippedOwnedFiles(graph, root),
    owned,
    root,
  });
  return { reply, changed };
}

/** patch_project (SPEC §9.4): description, rules, config, and the unmapped list in one call. */
export function patchProject(args: {
  description?: string;
  rules?: { add?: string[]; remove?: string[]; replace?: string };
  config?: MindPlanProjectConfigPatch;
  unmapped?: "record";
}): Record<string, unknown> {
  if (args.description === undefined && args.rules === undefined && args.config === undefined && args.unmapped === undefined) {
    throw blocked('patch_project needs description, rules, config, or unmapped: "record".');
  }
  if (args.unmapped !== undefined && args.unmapped !== "record") throw blocked('patch_project unmapped takes "record".');
  const files: string[] = [];
  const out: Record<string, unknown> = {};
  // Validate everything before writing anything: a refused part leaves no partial write.
  const config = args.config !== undefined ? nextConfig(args.config) : undefined;
  if (args.rules !== undefined) {
    const { add, remove, replace } = args.rules;
    const r = patchProjectRules({ rules: replace, add, remove });
    Object.assign(out, { path: r.path, rules_version: r.rules_version, count: r.count });
    if (r.added) out.added = r.added;
    if (r.removed) out.removed = r.removed;
    if (r.skipped) out.skipped = r.skipped;
    files.push(PROJECT_RELATIVE_PATH);
  }
  if (args.description !== undefined) {
    const d = patchProjectDescription({ description: args.description });
    out.path = d.path;
    files.push(PROJECT_RELATIVE_PATH);
  }
  if (config) {
    const written = writeProjectConfig(config, { force: true });
    out.config = written.config;
    files.push(written.path);
  }
  // After the config, so a universe this call widens is the one recorded.
  if (args.unmapped !== undefined) {
    const { reply, changed } = recordUnmappedFiles();
    out.unmapped = reply;
    if (changed) files.push(changed);
  }
  return { ...out, changed_files: changedFiles(files) };
}
