/**
 * Revision files: a shipped node's open revisions, one folder per change id,
 * `<node folder>/revisions/<change>/` holding `<id>.mdx` (frontmatter: the `Revision` record;
 * body: the revision's whole next text) and `decisions/` (`decisions-store.ts`). Ship or discard
 * deletes the folder (SPEC §4.5, §6.2).
 *
 * Every writer that takes a node also updates `node.open_revisions` in memory and returns
 * repo-relative POSIX `changed_files`.
 *
 * Revision frontmatter is flat: scalars (`id`, `type`, `change`, `change_ref`, `state`,
 * `opened_at`, `updated_at`, `why`, `title`, `description`, `role`), then block lists
 * `<edge>_add` / `<edge>_remove`, `implements_add` / `implements_remove`, `tests_add` /
 * `tests_remove`, `attributed`, `base` (`title=<hash>`, `section:<heading>=<hash>`, `edges=<hash>`,
 * `implements=<hash>`), and `live_changed`. List items that are not plain path characters are JSON
 * strings.
 */

import * as fs from "fs";
import * as path from "path";
import {
  CHANGE_ID_PATTERN,
  REVISION_EDGE_TYPES,
  isFoundationRole,
  isInactiveNode,
  isNextPipelineState,
  isPipelineNodeType,
  type EdgeDelta,
  type FoundationRole,
  type MindPlanNode,
  type NextPipelineState,
  type NodeType,
  type ProductionState,
  type Revision,
  type RevisionEdgeType,
} from "../f-domain-model/types.js";
import {
  applyDelta,
  baseOf,
  detectEol,
  emptyDelta,
  liveChangedParts,
  pickRevision,
  rebase,
  resolveRevisionChange,
  revisionFor,
  type RebaseLive,
} from "../f-revision-model/index.js";
import { RM_MAX_RETRIES, notePlanWrite, readFileRetry, withTransientRetry, writeFileRetry } from "../f-source-index/io.js";
import { repoRelative } from "../f-source-index/root-scope.js";
import { assertNoDecisionClash, decisionFolderFiles, decisionsDir, moveDecisions, readDecisionFiles } from "./decisions-store.js";
import {
  entityDir,
  entityRelativePath,
  joinNodeDecisions,
  liveMdxFilename,
  markdownRelativePath,
  oneBlankLineBelowFrontmatter,
  projectRoot,
  readMarkdown,
  scanFrontmatter,
  splitContext,
  splitNodeDecisions,
  splitNodeRules,
  unquote,
  validateChangeInput,
  withoutAtomicOps,
  withoutOwnedSections,
  writePromotedLive,
} from "./store.js";

/** Folder inside a node folder that holds one folder per open revision. */
export const REVISIONS_DIR = "revisions";

/** Most characters a revision's `why` may hold (SPEC §4.5). */
export const WHY_MAX_CHARS = 200;

/** One revision as read from disk. */
export interface RevisionFile {
  revision: Revision;
  /** The revision file's body (frontmatter excluded), as on disk. */
  body: string;
  /** Absolute path of `<id>.mdx`. */
  path: string;
}

/** `<nodeFolder>/revisions/<change>` (absolute in, absolute out). */
export function revisionDir(nodeFolder: string, change: string): string {
  return path.join(nodeFolder, REVISIONS_DIR, change);
}

/** Absolute path of a revision's territory file, `<node folder>/revisions/<change>/<id>.mdx`. */
export function revisionFilePath(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return path.join(revisionDir(entityDir(node), change), liveMdxFilename(node.id));
}

/** Repo-relative POSIX path of a revision's territory file, for `changed_files`. */
export function revisionRelativeFilePath(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return path.posix.join(entityRelativePath(node), REVISIONS_DIR, change, liveMdxFilename(node.id));
}

/** Absolute path of a revision's decisions folder. */
export function revisionDecisionsDir(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return decisionsDir(revisionDir(entityDir(node), change));
}

// ---------------------------------------------------------------------------
// File format
// ---------------------------------------------------------------------------

function blocked(message: string): Error {
  return new Error(`Blocked: ${message}`);
}

/** A Blocked error thrown after some files were already written (`changed_files`, repo-relative). */
export type BlockedWithWrites = Error & { changed_files?: string[] };

/** Attaches the files a write made before it Blocked, so a batch can still report them. */
export function withWrittenFiles(err: Error, files: string[]): BlockedWithWrites {
  const carried = err as BlockedWithWrites;
  carried.changed_files = [...new Set([...(carried.changed_files ?? []), ...files])];
  return carried;
}

/** The files an error says were written before it was thrown; empty for any other error. */
export function writtenFilesOf(err: unknown): string[] {
  const files = (err as BlockedWithWrites | null)?.changed_files;
  return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** A list item as written: plain when it holds only path characters, else a JSON string. */
function formatItem(value: string): string {
  return /^[A-Za-z0-9_./@=:+*-]+$/.test(value) ? value : JSON.stringify(value);
}

function listLines(key: string, items: string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return [`${key}:`, ...items.map((i) => `  - ${formatItem(i)}`)];
}

/**
 * One revision file's text: the flat frontmatter, a blank line, then `body`, every line ending
 * `eol`. The revision's `decisions` are not written: they live in its `decisions/` folder.
 */
export function formatRevisionFile(
  nodeId: string,
  nodeType: NodeType,
  revision: Revision,
  body: string,
  eol: "\n" | "\r\n" = "\n"
): string {
  const lines = ["---", `id: ${nodeId}`, `type: ${nodeType}`, `change: ${revision.change}`];
  if (revision.change_ref) lines.push(`change_ref: ${JSON.stringify(revision.change_ref)}`);
  lines.push(`state: ${revision.state}`, `opened_at: ${revision.opened_at}`, `updated_at: ${revision.updated_at}`);
  if (revision.why) lines.push(`why: ${JSON.stringify(revision.why)}`);
  lines.push(`title: ${JSON.stringify(revision.title)}`, `description: ${JSON.stringify(revision.description)}`);
  if (revision.role) lines.push(`role: ${revision.role}`);
  else if (revision.role_removed) lines.push("role_removed: true");
  for (const type of REVISION_EDGE_TYPES) {
    lines.push(...listLines(`${type}_add`, revision.edges[type]?.add));
    lines.push(...listLines(`${type}_remove`, revision.edges[type]?.remove));
  }
  lines.push(...listLines("implements_add", revision.implements.add));
  lines.push(...listLines("implements_remove", revision.implements.remove));
  lines.push(...listLines("tests_add", revision.tests.add));
  lines.push(...listLines("tests_remove", revision.tests.remove));
  lines.push(...listLines("attributed", revision.attributed));
  lines.push("base:");
  for (const [field, hash] of Object.entries(revision.base.scalars)) lines.push(`  - ${formatItem(`${field}=${hash}`)}`);
  for (const [heading, hash] of Object.entries(revision.base.sections)) {
    lines.push(`  - ${formatItem(`section:${heading}=${hash}`)}`);
  }
  if (revision.base.edges) lines.push(`  - ${formatItem(`edges=${revision.base.edges}`)}`);
  if (revision.base.implements) lines.push(`  - ${formatItem(`implements=${revision.base.implements}`)}`);
  lines.push(...listLines("live_changed", revision.live_changed));
  lines.push("---");
  return oneBlankLineBelowFrontmatter(`${lines.join(eol)}${eol}${body.replace(/\r?\n/g, eol)}`);
}

/** The revision file's list keys. */
function isRevisionList(key: string): boolean {
  return (
    /_(add|remove)$/.test(key) ||
    key === "base" ||
    key === "conflicts" ||
    key === "attributed" ||
    key === "split_into" ||
    key === "live_changed"
  );
}

/**
 * A conflict entry of a revision written before migration level 5, as a `live_changed` part:
 * `section:<heading>` stays, `scalar:<field>` is the field, a claim conflict is `implements`.
 */
function legacyConflictPart(entry: string): string {
  if (entry.startsWith("scalar:")) return entry.slice("scalar:".length);
  if (entry.startsWith("claim:")) return "implements";
  return entry;
}

/**
 * Parses one revision file of node `nodeId` into its `Revision` (without `decisions`) and body.
 * A file written before migration level 5 reads as the level-5 migration writes it: `in-review` is
 * `in-progress`, conflicts become `live_changed` on a `draft` revision, and `reason` / `split_into`
 * are dropped. Blocked when the frontmatter is missing, names another node, or holds an invalid
 * change id, state, or role.
 */
export function parseRevisionFile(text: string, nodeId: string): { revision: Revision; body: string } {
  const split = splitContext(text);
  if (!split) throw blocked(`revision file of "${nodeId}" has no YAML frontmatter.`);
  const scanned = scanFrontmatter(split.frontmatter.split(/\r?\n/).slice(1, -1).join("\n"), isRevisionList);
  const scalars = scanned.scalars;
  const lists = Object.fromEntries(Object.entries(scanned.lists).map(([k, items]) => [k, items.map(unquote)]));
  if ((scalars.id ?? nodeId) !== nodeId) throw blocked(`revision file names node "${scalars.id}", not "${nodeId}".`);
  const change = scalars.change ?? "";
  if (!CHANGE_ID_PATTERN.test(change)) throw blocked(`revision file of "${nodeId}" has invalid change id "${change}".`);
  let state = scalars.state ?? "";
  if (state === "in-review") state = "in-progress";
  if (!isNextPipelineState(state)) {
    throw blocked(`revision "${change}" of "${nodeId}" has invalid state "${state}". Allowed: draft, ready, in-progress.`);
  }
  if (!scalars.opened_at || !scalars.updated_at) {
    throw blocked(`revision "${change}" of "${nodeId}" must include opened_at and updated_at.`);
  }
  const delta = (key: string): EdgeDelta => ({ add: lists[`${key}_add`] ?? [], remove: lists[`${key}_remove`] ?? [] });
  const legacyConflicts = (lists.conflicts ?? []).map(legacyConflictPart);
  const revision: Revision = {
    change,
    state: legacyConflicts.length > 0 ? "draft" : state,
    opened_at: scalars.opened_at,
    updated_at: scalars.updated_at,
    title: scalars.title ?? "",
    description: scalars.description ?? "",
    edges: {},
    implements: delta("implements"),
    tests: delta("tests"),
    base: { scalars: {}, sections: {} },
    live_changed: sortedUnique([...(lists.live_changed ?? []), ...legacyConflicts]),
  };
  if (scalars.change_ref) revision.change_ref = scalars.change_ref;
  if (scalars.why) revision.why = scalars.why;
  if (scalars.role) {
    if (!isFoundationRole(scalars.role)) {
      throw blocked(`revision "${change}" of "${nodeId}" has invalid Foundation role "${scalars.role}".`);
    }
    revision.role = scalars.role;
  } else if (scalars.role_removed === "true") {
    revision.role_removed = true;
  }
  for (const type of REVISION_EDGE_TYPES) {
    const d = delta(type);
    if (d.add.length || d.remove.length) revision.edges[type] = d;
  }
  if (lists.attributed?.length) revision.attributed = lists.attributed;
  for (const entry of lists.base ?? []) {
    const eq = entry.lastIndexOf("=");
    if (eq <= 0) throw blocked(`revision "${change}" of "${nodeId}" has unreadable base entry "${entry}".`);
    const key = entry.slice(0, eq);
    const hash = entry.slice(eq + 1);
    if (key.startsWith("section:")) revision.base.sections[key.slice("section:".length)] = hash;
    else if (key === "edges") revision.base.edges = hash;
    else if (key === "implements") revision.base.implements = hash;
    else revision.base.scalars[key] = hash;
  }
  return { revision, body: split.body };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The folder names under `<nodeFolder>/revisions/`, sorted; missing or unreadable is empty. */
export function revisionFolderNames(nodeFolder: string): string[] {
  try {
    return fs
      .readdirSync(path.join(nodeFolder, REVISIONS_DIR), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Every open revision under `<nodeFolder>/revisions/`, sorted by change id, with its decisions. A
 * folder whose `<nodeId>.mdx` is missing is skipped; a file that does not parse is Blocked naming
 * the path. Read-only.
 */
export function readRevisions(nodeFolder: string, nodeId: string): RevisionFile[] {
  const dir = path.join(nodeFolder, REVISIONS_DIR);
  const out: RevisionFile[] = [];
  for (const name of revisionFolderNames(nodeFolder)) {
    const file = path.join(dir, name, liveMdxFilename(nodeId));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    let parsed: { revision: Revision; body: string };
    try {
      parsed = parseRevisionFile(readFileRetry(file), nodeId);
    } catch (err) {
      throw new Error(`${(err as Error).message} (${file})`);
    }
    if (parsed.revision.change !== name) {
      throw blocked(`revision file ${file} names change "${parsed.revision.change}", not its folder "${name}".`);
    }
    const decisions = readDecisionFiles(decisionsDir(path.join(dir, name)));
    if (decisions.length > 0) parsed.revision.decisions = decisions;
    out.push({ ...parsed, path: file });
  }
  return out;
}

/**
 * A revision whose live node changed outside the server (a merge) reads as stale at once (SPEC
 * §4.5): in memory it is `draft` with the moved parts in `live_changed`. Called by the loader with
 * the live side it parsed; the carry is written the next time the revision is written or moved.
 */
export function markStaleOnRead(revision: Revision, live: RebaseLive): void {
  const moved = liveChangedParts(revision.base, live);
  if (moved.length === 0) return;
  revision.state = "draft";
  revision.live_changed = sortedUnique([...revision.live_changed, ...moved]);
}

/** Sets the `next` view: exactly one open revision fills it, none or several leave it unset. */
export function syncNextView(node: MindPlanNode): void {
  const { change, view } = pickRevision(node, undefined, { strict: false });
  if (change !== null) node.next = view.next;
  else delete node.next;
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

/** The line ending of the node's live file (CRLF when it has any), else LF. */
function liveEol(node: MindPlanNode): "\n" | "\r\n" {
  try {
    return detectEol(readMarkdown(node, "current"));
  } catch {
    return "\n";
  }
}

function liveBody(node: Pick<MindPlanNode, "id" | "type">): { raw: string; body: string; separator: string } {
  const raw = readMarkdown(node, "current");
  const split = splitContext(raw);
  if (!split) throw blocked(`live file for "${node.id}" has no YAML frontmatter.`);
  return { raw, body: split.body, separator: split.separator };
}

function liveEdges(node: MindPlanNode): Partial<Record<RevisionEdgeType, string[]>> {
  const out: Partial<Record<RevisionEdgeType, string[]>> = {};
  for (const type of REVISION_EDGE_TYPES) if (node[type]?.length) out[type] = [...node[type]!];
  return out;
}

/** The live side of a node as the carry and the stale test compare it. */
export function liveSideOf(node: MindPlanNode, body?: string): RebaseLive {
  return {
    scalars: { title: node.title, description: node.description, role: node.role },
    body: withoutOwnedSections(body ?? liveBody(node).body),
    edges: liveEdges(node),
    implements: [...(node.implements ?? [])],
    tests: [...(node.tests ?? [])],
  };
}

/**
 * Reads the revision of `change` from disk (decisions from memory), carried onto current live when
 * live moved under it; Blocked when it is not open or its file is missing.
 */
export function loadRevision(node: MindPlanNode, change: string): { revision: Revision; body: string } {
  resolveRevisionChange(node, change);
  const file = revisionFilePath(node, change);
  if (!fs.existsSync(file)) throw blocked(`revision file of "${node.id}" for change "${change}" is missing (${file}).`);
  const parsed = parseRevisionFile(readFileRetry(file), node.id);
  const decisions = revisionFor(node, change)?.decisions;
  if (decisions?.length) parsed.revision.decisions = decisions;
  const carried = rebase({ liveNew: liveSideOf(node), revision: parsed.revision, revisionBody: parsed.body });
  return carried ? { revision: carried.revision, body: carried.body } : parsed;
}

/** Writes one revision file, replaces it in `node.open_revisions`, and returns its repo path. */
function storeRevision(node: MindPlanNode, revision: Revision, body: string): string {
  const file = revisionFilePath(node, revision.change);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileRetry(file, formatRevisionFile(node.id, node.type, revision, body, liveEol(node)));
  const others = (node.open_revisions ?? []).filter((r) => r.change !== revision.change);
  node.open_revisions = [...others, revision].sort((a, b) => (a.change < b.change ? -1 : a.change > b.change ? 1 : 0));
  syncNextView(node);
  return revisionRelativeFilePath(node, revision.change);
}

function dropRevision(node: MindPlanNode, change: string): void {
  const rest = (node.open_revisions ?? []).filter((r) => r.change !== change);
  if (rest.length > 0) node.open_revisions = rest;
  else delete node.open_revisions;
  syncNextView(node);
}

/** Deletes a revision folder (and `revisions/` when it ends empty); returns the files deleted. */
function deleteRevisionFolder(node: Pick<MindPlanNode, "id" | "type">, change: string): string[] {
  const dir = revisionDir(entityDir(node), change);
  const removed: string[] = [];
  if (!fs.existsSync(dir)) return removed;
  const walk = (abs: string): void => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else removed.push(repoRelative(child));
    }
  };
  walk(dir);
  notePlanWrite(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES });
  const parent = path.dirname(dir);
  if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) withTransientRetry(() => fs.rmdirSync(parent));
  return removed.sort();
}

/** Validates a `why` (one sentence, at most `WHY_MAX_CHARS`); returns it trimmed. */
export function validateWhy(why: string | undefined): string {
  const text = (why ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw blocked("force needs why: one sentence saying why this shipped node must change.");
  if (text.length > WHY_MAX_CHARS) throw blocked(`why is ${text.length} characters; keep it to ${WHY_MAX_CHARS}.`);
  return text;
}

/**
 * Opens a revision of shipped `node` under `change` in state `draft`: title and description from
 * `opts` or live, empty deltas except `edgeAdds`, `base` hashing live, and the live body without
 * its rules, decisions, or checklist. Blocked when the node is not a shipped pipeline node, is
 * retired, or already has a revision of `change`.
 */
export function openRevision(
  node: MindPlanNode,
  change: string,
  opts: {
    change_ref?: string;
    title?: string;
    description?: string;
    why?: string;
    edgeAdds?: { type: RevisionEdgeType; target: string }[];
  }
): { revision: Revision; changed_files: string[] } {
  if (!CHANGE_ID_PATTERN.test(change)) {
    throw blocked(`change id "${change}" must be a slug (lowercase letters, digits, "-" or "_").`);
  }
  validateChangeInput({ change_ref: opts.change_ref });
  if (!isPipelineNodeType(node.type) || !node.shipped_at) {
    throw blocked(`"${node.id}" is not a shipped Foundation, Interaction, or Interface; only those open revisions.`);
  }
  if (isInactiveNode(node)) throw blocked(`"${node.id}" is ${node.state}; a retired node opens no revision.`);
  if (revisionFor(node, change) || fs.existsSync(revisionDir(entityDir(node), change))) {
    throw blocked(`"${node.id}" already has an open revision of change "${change}".`);
  }
  const live = liveBody(node);
  const now = nowIso();
  const edges: Revision["edges"] = {};
  for (const e of opts.edgeAdds ?? []) {
    if ((node[e.type] ?? []).includes(e.target)) continue;
    const d = (edges[e.type] ??= emptyDelta());
    d.add = sortedUnique([...d.add, e.target]);
  }
  const revision: Revision = {
    change,
    state: "draft",
    opened_at: now,
    updated_at: now,
    title: opts.title ?? node.title,
    description: opts.description ?? node.description,
    edges,
    implements: emptyDelta(),
    tests: emptyDelta(),
    base: baseOf(liveSideOf(node, live.body)),
    live_changed: [],
  };
  if (opts.change_ref) revision.change_ref = opts.change_ref;
  if (opts.why) revision.why = opts.why;
  const body = withoutAtomicOps(withoutOwnedSections(live.body), node.type);
  const written = storeRevision(node, revision, body);
  return { revision, changed_files: [written] };
}

/** Deletes `revisions/<change>/` with its decisions. Blocked when the node has no revision of `change`. */
export function discardRevision(node: MindPlanNode, change: string): { changed_files: string[] } {
  resolveRevisionChange(node, change);
  const changed_files = deleteRevisionFolder(node, change);
  dropRevision(node, change);
  return { changed_files };
}

/** One revision a live change sent back to draft. */
export type ResetRevision = { change: string; live_changed: string[] };

/**
 * After the server wrote live: carries every open revision of `node` whose base no longer matches
 * live onto it, back in `draft` with `live_changed` (SPEC §4.5). Returns the paths written and the
 * revisions reset. Revisions in `except` are left alone (the one a ship is about to delete).
 */
export function resetStaleRevisions(
  node: MindPlanNode,
  except?: string
): { changed_files: string[]; reset: ResetRevision[] } {
  const changed_files: string[] = [];
  const reset: ResetRevision[] = [];
  const live = liveSideOf(node);
  for (const r of [...(node.open_revisions ?? [])]) {
    if (r.change === except) continue;
    const file = revisionFilePath(node, r.change);
    if (!fs.existsSync(file)) continue;
    const parsed = parseRevisionFile(readFileRetry(file), node.id);
    if (r.decisions?.length) parsed.revision.decisions = r.decisions;
    const carried = rebase({ liveNew: live, revision: parsed.revision, revisionBody: parsed.body });
    if (!carried) continue;
    carried.revision.updated_at = nowIso();
    changed_files.push(storeRevision(node, carried.revision, carried.body));
    reset.push({ change: r.change, live_changed: carried.revision.live_changed });
  }
  return { changed_files, reset };
}

/** Bytes of each file a ship may write or delete (null: absent), to put back when a write fails. */
type FileSnapshot = Map<string, Buffer | null>;

function snapshotFile(snap: FileSnapshot, abs: string): void {
  if (snap.has(abs)) return;
  if (!fs.existsSync(abs)) snap.set(abs, null);
  else if (fs.statSync(abs).isFile()) snap.set(abs, fs.readFileSync(abs));
}

function snapshotTree(snap: FileSnapshot, dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) snapshotTree(snap, child);
    else snapshotFile(snap, child);
  }
}

function restoreSnapshot(snap: FileSnapshot): void {
  for (const [abs, bytes] of snap) {
    notePlanWrite(abs);
    try {
      if (bytes === null) {
        if (fs.existsSync(abs)) fs.rmSync(abs, { force: true, maxRetries: RM_MAX_RETRIES });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, bytes);
      }
    } catch {
      // Best effort: the remaining files are still put back.
    }
  }
}

/** Whether a shipping revision changed only edges (its log kind is then `linked`). */
export function revisionChangesOnlyEdges(node: MindPlanNode, revision: Revision, body: string): boolean {
  const live = liveSideOf(node);
  const own = baseOf({
    scalars: { title: revision.title, description: revision.description, role: revision.role_removed ? undefined : revision.role ?? node.role },
    body,
    edges: live.edges,
    implements: applyDelta(node.implements, revision.implements),
  });
  const now = baseOf(live);
  return (
    JSON.stringify(own.scalars) === JSON.stringify(now.scalars) &&
    JSON.stringify(own.sections) === JSON.stringify(now.sections) &&
    own.implements === now.implements
  );
}

/**
 * Ships the revision of `change` (SPEC §4.5 Ship): writes live ⊕ the revision (scalars,
 * edges/claims/tests via `applyDelta`, body, role), with `state` = `opts.newState` and `shipped_at`
 * = `opts.now`; moves its decision files to the node's `decisions/`; deletes the revision folder;
 * then resets every sibling revision live moved under. Everything that can Block is checked before
 * the first write, and a failing write puts every file back. A stale revision does not ship.
 */
export function shipRevision(
  node: MindPlanNode,
  change: string,
  opts: { now: string; newState: ProductionState }
): { changed_files: string[]; reset: ResetRevision[]; revision: Revision; onlyEdges: boolean } {
  const loaded = loadRevision(node, change);
  if (loaded.revision.live_changed.length > 0) {
    throw blocked(
      `revision "${change}" of "${node.id}" is stale: live changed under it (${loaded.revision.live_changed.join(", ")}). ` +
        `Re-read live, update the revision, and move it to ready, then in-progress, before it ships.`
    );
  }
  const revision = loaded.revision;
  const body = loaded.body;
  const onlyEdges = revisionChangesOnlyEdges(node, revision, body);
  const before = liveBody(node);
  const fromDecisions = revisionDecisionsDir(node, change);
  const toDecisions = decisionsDir(entityDir(node));
  assertNoDecisionClash(fromDecisions, toDecisions);

  const edges: Partial<Record<RevisionEdgeType, string[]>> = {};
  for (const type of REVISION_EDGE_TYPES) edges[type] = applyDelta(node[type], revision.edges[type]);
  const implementsNew = applyDelta(node.implements, revision.implements);
  const testsNew = applyDelta(node.tests, revision.tests);
  const role = revision.role_removed ? undefined : revision.role ?? node.role;
  // Live decisions still in a `## Decisions` section stay there.
  const liveDecisionSection = splitNodeDecisions(splitNodeRules(before.body).body).section;
  const eol = detectEol(body);
  const promotedBody = joinNodeDecisions(withoutOwnedSections(body), liveDecisionSection);

  const snap: FileSnapshot = new Map();
  snapshotFile(snap, path.join(projectRoot(), ...markdownRelativePath(node, "current").split("/")));
  snapshotTree(snap, revisionDir(entityDir(node), change));
  for (const name of decisionFolderFiles(fromDecisions)) snapshotFile(snap, path.join(toDecisions, name));
  for (const r of node.open_revisions ?? []) snapshotFile(snap, revisionFilePath(node, r.change));
  const nodeBefore = structuredClone(node);

  const changed = new Set<string>();
  let reset: ResetRevision[] = [];
  try {
    for (const abs of moveDecisions(fromDecisions, toDecisions)) changed.add(repoRelative(abs));
    writePromotedLive(node, opts.newState, opts.now, {
      title: revision.title,
      description: revision.description,
      role,
      edges,
      implements: implementsNew,
      tests: testsNew,
      aliases: [...(node.aliases ?? [])],
      body: promotedBody,
      eol,
      separator: `${eol}${eol}`,
    });
    changed.add(markdownRelativePath(node, "current"));
    if (revision.decisions?.length) node.decisions = [...(node.decisions ?? []), ...revision.decisions];
    for (const rel of deleteRevisionFolder(node, change)) changed.add(rel);
    dropRevision(node, change);
    const siblings = resetStaleRevisions(node);
    for (const f of siblings.changed_files) changed.add(f);
    reset = siblings.reset;
  } catch (err) {
    restoreSnapshot(snap);
    for (const key of Object.keys(node)) delete (node as unknown as Record<string, unknown>)[key];
    Object.assign(node, nodeBefore);
    throw err;
  }
  return { changed_files: [...changed], reset, revision, onlyEdges };
}

/**
 * Replaces one delta of the revision of `change` (`field`: an edge type, `implements`, or `tests`),
 * stored trimmed against live and sorted; sets `updated_at`.
 */
export function writeRevisionDelta(
  node: MindPlanNode,
  change: string,
  field: RevisionEdgeType | "implements" | "tests",
  delta: EdgeDelta
): { changed_files: string[] } {
  const isEdge = (REVISION_EDGE_TYPES as readonly string[]).includes(field);
  if (!isEdge && field !== "implements" && field !== "tests") {
    throw blocked(`"${field}" is not a revision delta; use an edge type, implements, or tests.`);
  }
  const { revision, body } = loadRevision(node, change);
  const live = new Set(field === "implements" ? node.implements ?? [] : field === "tests" ? node.tests ?? [] : node[field] ?? []);
  const trimmed: EdgeDelta = {
    add: sortedUnique(delta.add.filter((v) => !live.has(v))),
    remove: sortedUnique(delta.remove.filter((v) => live.has(v))),
  };
  if (field === "implements") revision.implements = trimmed;
  else if (field === "tests") revision.tests = trimmed;
  else if (trimmed.add.length || trimmed.remove.length) revision.edges[field] = trimmed;
  else delete revision.edges[field];
  revision.updated_at = nowIso();
  return { changed_files: [storeRevision(node, revision, body)] };
}

/** The scalars `writeRevision` patches; `role: null` removes the role, `change_ref: ""` clears it. */
export type RevisionScalarsPatch = {
  title?: string;
  description?: string;
  role?: FoundationRole | null;
  change_ref?: string;
  attributed?: string[];
  why?: string;
};

/**
 * One write of the revision of `change`: any of a new body (its `## Rules` and `## Decisions`
 * sections are ignored), scalars, and pipeline `state`, stored once with a new `updated_at`. Moving
 * to `ready` clears `live_changed` (the agent re-evaluated it).
 */
export function writeRevision(
  node: MindPlanNode,
  change: string,
  patch: { body?: string; scalars?: RevisionScalarsPatch; state?: NextPipelineState }
): { changed_files: string[] } {
  const scalars = patch.scalars ?? {};
  if (scalars.change_ref !== undefined) validateChangeInput({ change_ref: scalars.change_ref });
  if (scalars.role != null && !isFoundationRole(scalars.role)) {
    throw blocked(`invalid Foundation role "${scalars.role}". Allowed: assembler, infra, design-system, adapter.`);
  }
  if (patch.state !== undefined && !isNextPipelineState(patch.state)) {
    throw blocked(`invalid revision state "${patch.state}". Allowed: draft, ready, in-progress.`);
  }
  const loaded = loadRevision(node, change);
  const revision = loaded.revision;
  const body = patch.body === undefined ? loaded.body : withoutOwnedSections(patch.body);
  if (scalars.title !== undefined) revision.title = scalars.title;
  if (scalars.description !== undefined) revision.description = scalars.description;
  if (scalars.role === null) {
    delete revision.role;
    revision.role_removed = true;
  } else if (scalars.role !== undefined) {
    revision.role = scalars.role;
    delete revision.role_removed;
  }
  if (scalars.change_ref === "") delete revision.change_ref;
  else if (scalars.change_ref !== undefined) revision.change_ref = scalars.change_ref;
  if (scalars.why !== undefined) revision.why = scalars.why;
  if (scalars.attributed !== undefined) {
    if (scalars.attributed.length > 0) revision.attributed = [...new Set(scalars.attributed)];
    else delete revision.attributed;
  }
  if (patch.state !== undefined) {
    revision.state = patch.state;
    if (patch.state === "ready") revision.live_changed = [];
  }
  revision.updated_at = nowIso();
  return { changed_files: [storeRevision(node, revision, body)] };
}

export function writeRevisionScalars(node: MindPlanNode, change: string, patch: RevisionScalarsPatch): { changed_files: string[] } {
  return writeRevision(node, change, { scalars: patch });
}

export function writeRevisionBody(node: MindPlanNode, change: string, body: string): { changed_files: string[] } {
  return writeRevision(node, change, { body });
}

export function writeRevisionState(node: MindPlanNode, change: string, state: NextPipelineState): { changed_files: string[] } {
  return writeRevision(node, change, { state });
}
