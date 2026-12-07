/**
 * Graph migration (SPEC §1.3): the one idempotent pass that brings a graph at migration level 4
 * (`mindplan-mcp` 0.27) to level 5. `setup_project` runs it. A graph below level 4 predates this
 * release and is Blocked until 0.27 has brought it to level 4. Owned by Foundation
 * f-graph-migrations.
 */

import * as fs from "fs";
import * as path from "path";
import { REVISION_EDGE_TYPES, type RevisionEdgeType } from "../f-domain-model/types.js";
import { loadProjectConfig, writeProjectConfig } from "../f-source-index/config.js";
import { RM_MAX_RETRIES, notePlanWrite, readFileRetry, writeFileRetry } from "../f-source-index/io.js";
import { repoRelative } from "../f-source-index/root-scope.js";
import { parseRuleChecks } from "../f-graph-search/rule-checks.js";
import {
  MINDPLAN_DIR,
  listNodeFolders,
  liveMdxFilename,
  loadGraph,
  mindplanRoot,
  parseFrontmatter,
  projectRoot,
} from "../f-territory-store/store.js";
import {
  REVISIONS_DIR,
  WHY_MAX_CHARS,
  formatRevisionFile,
  liveSideOf,
  openRevision,
  parseRevisionFile,
  revisionFolderNames,
  writeRevisionDelta,
} from "../f-territory-store/revisions.js";
import { applyDelta, baseOf, revisionFor } from "../f-revision-model/index.js";
import { loadProjectBrief } from "../f-territory-store/project.js";

/** The migration level this server brings a graph to. */
export const MIGRATION_LEVEL = 5;

/** The lowest level the level-5 migration starts from. */
export const MIGRATION_FROM = 4;

/** What one run of the level-5 migration changed. */
export type MigrationReport = {
  stateMoved: string[];
  plannedEdgesConverted: string[];
  revisionsRewritten: string[];
  fieldsRemoved: string[];
  headingsRenamed: string[];
  checklistCleaned: string[];
  attachmentsRemoved: string[];
  confirmationsRemoved: string[];
  configCleaned: boolean;
  leftovers: string[];
};

const LEGACY_SCALARS = ["revisions", "churn", "churn_behavior", "churn_wiring", "churn_at", "split_at"];
const LEGACY_LISTS = ["split_into", "added_claims", "planned"];
const HEADING_RENAMES: [RegExp, string][] = [
  [/^## (PRD \/ Execution Logic|Execution Logic|PRD)[ \t]*$/gm, "## Behavior"],
  [/^## Shared Substrate Spec[ \t]*$/gm, "## Contract"],
];
const DEFAULT_ITEM = /^[ \t]*[-*+][ \t]+\[[ xX]\][^\n]*\{#(spec|impl|verify)(?:[ \t]+(?:build|review|deploy))?\}[^\n]*\n?/gm;
const KIND_TAG = /\{#([a-z0-9-]+)[ \t]+(?:build|review|deploy)\}/g;

function eolOf(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Split normalized text into frontmatter inner lines and body; null without frontmatter. */
function splitRaw(text: string): { inner: string; body: string } | null {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return null;
  return { inner: m[1], body: text.slice(m[0].length) };
}

function joinRaw(inner: string, body: string): string {
  return `---\n${inner}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`;
}

/** Removes the legacy scalars and lists from frontmatter lines; returns the names removed. */
function stripLegacyFields(inner: string): { inner: string; removed: string[] } {
  const removed: string[] = [];
  let out = inner;
  for (const key of LEGACY_SCALARS) {
    const re = new RegExp(`^${key}:.*(\\n|$)`, "m");
    if (re.test(out)) {
      out = out.replace(re, "");
      removed.push(key);
    }
  }
  for (const key of LEGACY_LISTS) {
    const re = new RegExp(`^${key}:[^\\n]*(\\n[ \\t]+-[^\\n]*)*(\\n|$)`, "m");
    if (re.test(out)) {
      out = out.replace(re, "");
      removed.push(key);
    }
  }
  return { inner: out.replace(/\n+$/, ""), removed };
}

/** The `why` of a level-4 revision: its legacy `reason`, else a note that it predates level 5. */
function legacyWhy(raw: string): string {
  const fm = splitRaw(raw.replace(/\r\n/g, "\n"))?.inner ?? "";
  const m = /^reason:[ \t]*(.*)$/m.exec(fm);
  const reason = (m?.[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const why = reason || "Opened before migration level 5.";
  return why.length > WHY_MAX_CHARS ? `${why.slice(0, WHY_MAX_CHARS - 1)}…` : why;
}

/** Renames the level-4 headings; true when the body changed. */
function renameHeadings(body: string): string {
  let out = body;
  for (const [re, to] of HEADING_RENAMES) out = out.replace(re, to);
  return out;
}

/** Drops the default items and kind tags, and a checklist section left with nothing in it. */
function cleanChecklist(body: string): string {
  let out = body.replace(DEFAULT_ITEM, "").replace(KIND_TAG, "{#$1}");
  out = out.replace(/^## (Atomic Ops|Checklist)[ \t]*\n(\s*\n)*(?=## |$(?![\s\S]))/gm, "");
  return out;
}

/** Drops an `## Attachments` section that links nothing. */
function dropEmptyAttachments(body: string): string {
  return body.replace(/^## Attachments[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m, (section, content: string) =>
    /\]\(/.test(content) ? section : ""
  );
}

function tidy(body: string): string {
  return body.replace(/\n{3,}/g, "\n\n");
}

function writeIfChanged(abs: string, before: string, after: string): boolean {
  if (after === before) return false;
  writeFileRetry(abs, after);
  return true;
}

/** Runs the level-5 migration on the graph at the project root. Idempotent. */
export function migrateToLevel5(): MigrationReport {
  const root = projectRoot();
  const report: MigrationReport = {
    stateMoved: [],
    plannedEdgesConverted: [],
    revisionsRewritten: [],
    fieldsRemoved: [],
    headingsRenamed: [],
    checklistCleaned: [],
    attachmentsRemoved: [],
    confirmationsRemoved: [],
    configCleaned: false,
    leftovers: [],
  };
  const planned: { id: string; change: string; type: RevisionEdgeType; target: string }[] = [];
  // Revisions that were current against live before this pass: renaming a heading or dropping an
  // empty section is not a live change, so they get a fresh base below instead of reading as stale.
  const currentBefore = new Set<string>();
  for (const node of loadGraph().nodes) {
    for (const rev of node.open_revisions ?? []) if (rev.live_changed.length === 0) currentBefore.add(`${node.id}@${rev.change}`);
  }

  for (const folder of listNodeFolders(root)) {
    const live = path.join(folder.abs, liveMdxFilename(folder.id));
    if (!fs.existsSync(live)) continue;
    const raw = readFileRetry(live);
    const eol = eolOf(raw);
    const text = raw.replace(/\r\n/g, "\n");
    const split = splitRaw(text);
    if (!split) continue;
    let { inner, body } = split;
    const fm = parseFrontmatter(raw);
    for (const p of fm?.planned ?? []) planned.push({ id: folder.id, change: p.change, type: p.type, target: p.target });
    const state = /^state:\s*(.*)$/m.exec(inner)?.[1]?.trim();
    if (state === "in-review") {
      inner = inner.replace(/^state:.*$/m, `state: ${folder.type === "Bug" ? "fixing" : "in-progress"}`);
      report.stateMoved.push(folder.id);
    }
    const stripped = stripLegacyFields(inner);
    inner = stripped.inner;
    if (stripped.removed.length) report.fieldsRemoved.push(`${folder.id}: ${stripped.removed.join(", ")}`);
    const renamed = renameHeadings(body);
    if (renamed !== body) report.headingsRenamed.push(folder.id);
    const cleaned = folder.type === "Bug" ? renamed : cleanChecklist(renamed);
    if (cleaned !== renamed) report.checklistCleaned.push(folder.id);
    body = tidy(dropEmptyAttachments(cleaned));
    writeIfChanged(live, raw, joinRaw(inner, body).replace(/\n/g, eol));

    // Attachments: an empty folder goes; one with real files stays for the user to move.
    const att = path.join(folder.abs, "attachments");
    if (fs.existsSync(att)) {
      const real = fs.readdirSync(att).filter((n) => n !== ".gitkeep");
      if (real.length === 0) {
        notePlanWrite(att);
        fs.rmSync(att, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES });
        report.attachmentsRemoved.push(folder.id);
      } else {
        report.leftovers.push(`${repoRelative(att)} holds ${real.length} file(s); attachments are gone in this release: move them out of mindplan/.`);
      }
    }
    const confirmed = path.join(folder.abs, "confirmed.json");
    if (fs.existsSync(confirmed)) {
      notePlanWrite(confirmed);
      fs.rmSync(confirmed, { force: true, maxRetries: RM_MAX_RETRIES });
      report.confirmationsRemoved.push(folder.id);
    }

    // Revisions: parse (in-review → in-progress, conflicts → live_changed) and write in the new format.
    for (const change of revisionFolderNames(folder.abs)) {
      const file = path.join(folder.abs, REVISIONS_DIR, change, liveMdxFilename(folder.id));
      if (!fs.existsSync(file)) continue;
      const revRaw = readFileRetry(file);
      const parsed = parseRevisionFile(revRaw, folder.id);
      // A level-4 revision was opened on purpose: carry its reason as the why, so it takes text edits.
      if (!parsed.revision.why) parsed.revision.why = legacyWhy(revRaw);
      const revBody = tidy(dropEmptyAttachments(cleanChecklist(renameHeadings(parsed.body.replace(/\r\n/g, "\n")))));
      const revAtt = path.join(folder.abs, REVISIONS_DIR, change, "attachments");
      if (fs.existsSync(revAtt) && fs.readdirSync(revAtt).every((n) => n === ".gitkeep")) {
        fs.rmSync(revAtt, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES });
      }
      const out = formatRevisionFile(folder.id, folder.type, parsed.revision, revBody, eolOf(revRaw));
      if (writeIfChanged(file, revRaw, out)) report.revisionsRewritten.push(`${folder.id}@${change}`);
    }
  }

  // Revisions recorded no edge or claim hash before level 5: hash live as it is now. A revision that
  // was current before this pass takes the whole base of migrated live.
  const graph = loadGraph();
  for (const node of graph.nodes) {
    for (const rev of node.open_revisions ?? []) {
      const wasCurrent = currentBefore.has(`${node.id}@${rev.change}`) && Object.keys(rev.base.scalars).length > 0;
      if (!wasCurrent && rev.base.edges !== undefined && rev.base.implements !== undefined) continue;
      const full = baseOf({
        ...liveSideOf(node),
        edges: Object.fromEntries(REVISION_EDGE_TYPES.map((t) => [t, node[t] ?? []])),
        implements: applyDelta(node.implements, { add: [], remove: [] }),
      });
      const revFile = path.join(root, MINDPLAN_DIR, folderOf(node.type), node.id, REVISIONS_DIR, rev.change, liveMdxFilename(node.id));
      const revRaw = readFileRetry(revFile);
      const parsed = parseRevisionFile(revRaw, node.id);
      parsed.revision.base = wasCurrent ? full : { ...parsed.revision.base, edges: full.edges, implements: full.implements };
      writeIfChanged(revFile, revRaw, formatRevisionFile(node.id, node.type, parsed.revision, parsed.body, eolOf(revRaw)));
    }
  }

  // Planned edges become edges in a draft revision of their change (opened when the node has none).
  for (const p of planned) {
    const g = loadGraph();
    const node = g.nodes.find((n) => n.id === p.id);
    if (!node || !node.shipped_at) continue;
    if ((node[p.type] ?? []).includes(p.target)) continue;
    const rev = revisionFor(node, p.change);
    if (rev) {
      const d = rev.edges[p.type] ?? { add: [], remove: [] };
      if (!d.add.includes(p.target)) writeRevisionDelta(node, p.change, p.type, { add: [...d.add, p.target], remove: d.remove });
    } else {
      openRevision(node, p.change, { edgeAdds: [{ type: p.type, target: p.target }] });
    }
    report.plannedEdgesConverted.push(`${p.id} -${p.type}-> ${p.target} (${p.change})`);
  }

  // Config: blocks this release does not know are dropped.
  const configFile = path.join(root, MINDPLAN_DIR, "config.json");
  if (fs.existsSync(configFile)) {
    const before = fs.readFileSync(configFile, "utf-8");
    writeProjectConfig(loadProjectConfig(root), { force: true });
    report.configCleaned = fs.readFileSync(configFile, "utf-8") !== before;
  }

  // Rule checks that are not command checks.
  const ruleSources: [string, string][] = [["project", loadProjectBrief().rules]];
  for (const n of loadGraph().nodes) if (n.rules) ruleSources.push([n.id, n.rules]);
  for (const [source, text] of ruleSources) {
    for (const p of parseRuleChecks(text).problems) {
      report.leftovers.push(`${source}: rule "${p.rule}" has a check this release does not run (${p.problem}); rewrite it as a command check or remove it.`);
    }
  }
  return report;
}

function folderOf(type: string): string {
  return { Capability: "capabilities", Foundation: "foundations", Interaction: "interactions", Interface: "interfaces", Bug: "bugs" }[type]!;
}

/** Adds `map.md` to `mindplan/.gitignore` (created when missing). Returns whether it wrote. */
export function ignoreMapLine(): boolean {
  const file = path.join(mindplanRoot(), ".gitignore");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
  if (/^\/?map\.md\s*$/m.test(before)) return false;
  writeFileRetry(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}map.md\n`);
  return true;
}

/** Writes the default config when the project has none. */
export function writeDefaultConfig(): void {
  writeProjectConfig({ sources: ["src/**"], exclude: [] });
}
