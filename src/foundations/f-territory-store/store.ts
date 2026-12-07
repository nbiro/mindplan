/**
 * File system persistence for MindPlan.
 *
 * Layout (relative to the project root, i.e. MINDPLAN_ROOT or process.cwd()):
 *   /mindplan/map.md                       — auto-generated Mermaid snapshot (after each mutation; git-ignored)
 *   /mindplan/components/                  — project-specific MDX components (opaque to the compiler)
 *   /mindplan/capabilities/<id>/<id>.mdx          (legacy: current.mdx)
 *   /mindplan/foundations/<id>/<id>.mdx       (+ revisions/<change>/<id>.mdx per open revision; legacy: current.mdx)
 *   /mindplan/interactions/<id>/<id>.mdx      (+ revisions/<change>/<id>.mdx per open revision; legacy: current.mdx)
 *   /mindplan/interfaces/<id>/<id>.mdx        (+ revisions/<change>/<id>.mdx per open revision; legacy: current.mdx)
 *   /mindplan/bugs/<id>/<id>.mdx              (legacy: current.mdx)
 *
 * Owned source files are declared via server-owned `implements` (not prescribed folders).
 * Live node records and outgoing edge arrays live in the live MDX YAML frontmatter.
 * A shipped node's open revisions live under `revisions/<change>/` (revisions.ts); ship and
 * discard delete the folder. A `<id>.next.mdx` from a release before migration level 4 is not
 * read: the version gate names upgrade_project, whose level-4 migration moves it (legacy-next.ts).
 * New files use the id names. An existing current.mdx / next.mdx stays in use.
 * When both names exist for one slot, the id-named file is kept and the legacy file is deleted.
 * Callers report those deletions via drainRemovedLegacyFiles().
 */

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import type {
  BugSeverity,
  DecisionRecord,
  EdgeType,
  FoundationRole,
  MindPlanEdge,
  MindPlanGraph,
  MindPlanNode,
  NodeType,
} from "../f-domain-model/types.js";
import {
  BUG_SEVERITIES,
  CHANGE_ID_PATTERN,
  DECISION_ID_PATTERN,
  GRAPH_VERSION,
  isFoundationRole,
  isInactiveNode,
  isPipelineNodeType,
  NODE_TYPES,
  REVISION_EDGE_TYPES,
  type RevisionEdgeType,
} from "../f-domain-model/types.js";
import { decisionsSectionRange, detectEol, fencedLines, levelTwoHeadings, rulesSectionRange } from "../f-revision-model/index.js";
import { normalizeClaimList } from "../f-source-index/claims.js";
import { loadProjectConfig } from "../f-source-index/config.js";
import { graphCacheFor, type FolderRef } from "../f-graph-cache/cache.js";
import {
  resolveProjectRoot,
  rootKey,
  scopedRemovedLegacyFiles,
  type RemovedLegacyFile,
} from "../f-source-index/root-scope.js";
import { RM_MAX_RETRIES, notePlanWrite, readFileRetry, unlinkRetry, writeFileRetry } from "../f-source-index/io.js";
import { packageVersion } from "./version.js";
import { decisionsDir, readDecisionFiles } from "./decisions-store.js";
import { liveSideOf, markStaleOnRead, readRevisions, syncNextView } from "./revisions.js";

export {
  CONFIG_FILENAME,
  loadProjectConfig,
  projectConfigPath,
  projectConfigRelativePath,
  validateConfig,
  writeProjectConfig,
  type MindPlanProjectConfig,
  type WriteProjectConfigResult,
} from "../f-source-index/config.js";
import {
  appendChecklistItems,
  toggleChecklistItems,
  type CheckboxToggle,
  type NewChecklistItem,
} from "./checklist.js";
const TYPE_DIRS: Record<NodeType, string> = {
  Capability: "capabilities",
  Foundation: "foundations",
  Interaction: "interactions",
  Interface: "interfaces",
  Bug: "bugs",
};

const DIR_TO_TYPE: Record<string, NodeType> = {
  capabilities: "Capability",
  foundations: "Foundation",
  interactions: "Interaction",
  interfaces: "Interface",
  bugs: "Bug",
};

const EDGE_FIELDS = [
  "belongs_to",
  "depends_on",
  "exposes",
  "leads_to",
  "affects",
  "mounts",
] as const;
type EdgeField = (typeof EDGE_FIELDS)[number];

/**
 * Array fields parsed like edges (YAML list or inline). `added_claims`, `tests`, `aliases`,
 * `planned`, `attributed`, and `split_into` are parsed here but are not stripped by
 * `stripListFieldLines`, so frontmatter rewriters that do not know them keep them verbatim.
 */
const LIST_FIELDS = [
  ...EDGE_FIELDS,
  "implements",
  "added_claims",
  "tests",
  "aliases",
  "planned",
  "attributed",
  "split_into",
] as const;
type ListField = (typeof LIST_FIELDS)[number];

export const MINDPLAN_DIR = "mindplan";
export const AGENT_DIR = "agent";
export const SRC_DIR = "src";
/** Live territory record for new nodes. Named by node id so review diffs show which node changed. */
export function liveMdxFilename(id: string): string {
  return `${id}.mdx`;
}
/** In-flight evolution file for new nodes. */
export function nextMdxFilename(id: string): string {
  return `${id}.next.mdx`;
}
/** Previous live filename. Still read and written when that file is the one on disk. */
export const LEGACY_LIVE_FILENAME = "current.mdx";
/** Previous evolution filename. Still read and written when that file is the one on disk. */
export const LEGACY_NEXT_FILENAME = "next.mdx";
export const ATTACHMENTS_DIR = "attachments";
/** The legacy next file's attachments folder: only a leftover mirror twin's is still removed here. */
const NEXT_ATTACHMENTS_DIR = "next-attachments";
export const COMPONENTS_DIR = "components";

export type TerritorySlot = "current" | "next";
export function mindplanRoot(): string {
  return path.join(resolveProjectRoot(), MINDPLAN_DIR);
}

export function agentRoot(): string {
  return path.join(mindplanRoot(), AGENT_DIR);
}

export function typeDir(type: NodeType): string {
  return TYPE_DIRS[type];
}

/** Absolute path to an entity's folder, e.g. /mindplan/interactions/i-orient-plan */
export function entityDir(node: Pick<MindPlanNode, "id" | "type">): string {
  return path.join(mindplanRoot(), TYPE_DIRS[node.type], node.id);
}

/**
 * Delete the folder of a Foundation, Interaction, or Interface that never shipped: its `<id>.mdx`,
 * attachments, decisions, and `confirmed.json`. Returns the deleted files, project-relative.
 * Blocked for a node that shipped or once did (`shipped_at`, or a `revisions` count above zero:
 * `force_unship` clears `shipped_at` but keeps the count and the decisions of its shipped life), a
 * Capability, and a Bug. It reads no edges: the caller makes sure nothing that stays points here.
 */
export function removeNode(node: MindPlanNode): string[] {
  if (node.type !== "Foundation" && node.type !== "Interaction" && node.type !== "Interface") {
    throw new Error(`Blocked: "${node.id}" is a ${node.type}; only a never-shipped Foundation, Interaction, or Interface is removed.`);
  }
  if (node.shipped_at) {
    throw new Error(`Blocked: "${node.id}" has shipped; a node that shipped keeps its folder and history.`);
  }
  const dir = entityDir(node);
  const removed: string[] = [];
  if (!fs.existsSync(dir)) return removed;
  const root = projectRoot();
  const walk = (abs: string): void => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else removed.push(path.relative(root, child).split(path.sep).join("/"));
    }
  };
  walk(dir);
  notePlanWrite(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES });
  return removed.sort();
}

/** Project-relative path to an entity folder, e.g. mindplan/interactions/i-orient-plan */
export function entityRelativePath(node: Pick<MindPlanNode, "id" | "type">): string {
  return path.posix.join(MINDPLAN_DIR, TYPE_DIRS[node.type], node.id);
}

/**
 * Historical package path hint (src/<kind>/<id>). Not ownership authority —
 * use `implements` / set_implementation_files. Kept for init migration seeding.
 */
export function implementationRelativePath(
  node: Pick<MindPlanNode, "id" | "type">
): string | null {
  if (!isPipelineNodeType(node.type)) return null;
  return path.posix.join(SRC_DIR, TYPE_DIRS[node.type], node.id);
}

/** Absolute path to the historical package directory, or null. */
export function implementationDir(node: Pick<MindPlanNode, "id" | "type">): string | null {
  const rel = implementationRelativePath(node);
  if (!rel) return null;
  return path.join(projectRoot(), ...rel.split("/"));
}

export function markdownPath(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): string {
  return path.join(entityDir(node), territorySlotFilename(node, slot));
}

/** Project-relative path of the live or evolution MDX file actually on disk (or the name a new file will use). */
export function markdownRelativePath(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): string {
  return `${entityRelativePath(node)}/${territorySlotFilename(node, slot)}`;
}

function preferredSlotFilename(id: string, slot: TerritorySlot): string {
  return slot === "next" ? nextMdxFilename(id) : liveMdxFilename(id);
}

function legacySlotFilename(slot: TerritorySlot): string {
  return slot === "next" ? LEGACY_NEXT_FILENAME : LEGACY_LIVE_FILENAME;
}

export type { RemovedLegacyFile };

/**
 * Outside a call scope (the CLI, a test harness): per project root, so a load of one checkout
 * never drains another checkout's removals. A tool call keeps its own list in its scope.
 */
const removedLegacyFilesByRoot = new Map<string, RemovedLegacyFile[]>();

function removedLegacyFiles(): RemovedLegacyFile[] {
  const scoped = scopedRemovedLegacyFiles();
  if (scoped) return scoped;
  const key = rootKey(projectRoot());
  let list = removedLegacyFilesByRoot.get(key);
  if (!list) {
    list = [];
    removedLegacyFilesByRoot.set(key, list);
  }
  return list;
}

/** Paths deleted because the id-named file was kept (in this call, else under the current root). Clears the list. */
export function drainRemovedLegacyFiles(): RemovedLegacyFile[] {
  const list = removedLegacyFiles();
  return list.splice(0, list.length);
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** True when both paths are the same directory entry (including a case-only difference on Windows). */
function sameFilesystemEntry(preferredPath: string, legacyPath: string): boolean {
  if (path.basename(preferredPath).toLowerCase() === path.basename(legacyPath).toLowerCase()) {
    return true;
  }
  try {
    return fs.realpathSync.native(preferredPath) === fs.realpathSync.native(legacyPath);
  } catch {
    return false;
  }
}

/**
 * When both the id-named file and the legacy file exist, the id-named file wins.
 * Returns true when the legacy file was deleted. A same-file pair (id `current`, or a
 * case-only alias) is left in place. A non-file at the id name is not treated as the winner.
 */
export function removeLegacyIfIdNamedExists(
  folder: string,
  id: string,
  slot: TerritorySlot,
  folderRel: string
): boolean {
  const preferred = preferredSlotFilename(id, slot);
  const legacy = legacySlotFilename(slot);
  if (preferred.toLowerCase() === legacy.toLowerCase()) return false;
  const preferredPath = path.join(folder, preferred);
  const legacyPath = path.join(folder, legacy);
  if (!isRegularFile(preferredPath) || !isRegularFile(legacyPath)) return false;
  if (sameFilesystemEntry(preferredPath, legacyPath)) return false;
  const legacyRel = `${folderRel}/${legacy}`;
  const preferredRel = `${folderRel}/${preferred}`;
  try {
    unlinkRetry(legacyPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Blocked: could not remove ${legacyRel} while keeping ${preferredRel} (${detail}). Fix ${legacyRel} by hand.`
    );
  }
  removedLegacyFiles().push({ from: legacyRel, to: preferredRel });
  return true;
}

/**
 * Legacy files a graph load would delete (`removeLegacyIfIdNamedExists`): a `current.mdx` or
 * `next.mdx` beside its id-named twin, as repo-relative paths. Reads only; never removes.
 */
export function pendingLegacyRemovals(): string[] {
  const out: string[] = [];
  const root = mindplanRoot();
  for (const dirName of Object.keys(DIR_TO_TYPE)) {
    const typePath = path.join(root, dirName);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(typePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(typePath, entry.name);
      for (const slot of ["current", "next"] as TerritorySlot[]) {
        const preferred = preferredSlotFilename(entry.name, slot);
        const legacy = legacySlotFilename(slot);
        if (preferred.toLowerCase() === legacy.toLowerCase()) continue;
        const preferredPath = path.join(folder, preferred);
        const legacyPath = path.join(folder, legacy);
        if (!isRegularFile(preferredPath) || !isRegularFile(legacyPath)) continue;
        if (sameFilesystemEntry(preferredPath, legacyPath)) continue;
        out.push(path.posix.join(MINDPLAN_DIR, dirName, entry.name, legacy));
      }
    }
  }
  return out.sort();
}

/**
 * Filename for this slot. An existing legacy file wins over creating an id-named one.
 * New files use the id name, except a new evolution follows a legacy live file.
 * When both names exist, the legacy file is deleted and the id name is used.
 */
export function territorySlotFilename(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): string {
  const preferred = preferredSlotFilename(node.id, slot);
  const legacy = legacySlotFilename(slot);
  if (preferred === legacy) return preferred;
  const folder = entityDir(node);
  removeLegacyIfIdNamedExists(folder, node.id, slot, entityRelativePath(node));
  const preferredExists = fs.existsSync(path.join(folder, preferred));
  const legacyExists = fs.existsSync(path.join(folder, legacy));
  if (preferredExists) return preferred;
  if (legacyExists) return legacy;
  if (slot === "next" && liveFileIsLegacy(folder, node.id)) return legacy;
  return preferred;
}

function liveFileIsLegacy(folder: string, id: string): boolean {
  const preferred = liveMdxFilename(id);
  if (preferred === LEGACY_LIVE_FILENAME) return false;
  return (
    fs.existsSync(path.join(folder, LEGACY_LIVE_FILENAME)) &&
    !fs.existsSync(path.join(folder, preferred))
  );
}

/** Absolute path of the live or evolution file when one name exists. Null when neither does. */
function existingSlotFile(
  folder: string,
  id: string,
  slot: TerritorySlot,
  folderRel: string
): string | null {
  const preferred = preferredSlotFilename(id, slot);
  const legacy = legacySlotFilename(slot);
  const preferredPath = path.join(folder, preferred);
  const legacyPath = path.join(folder, legacy);
  if (preferred === legacy) return fs.existsSync(preferredPath) ? preferredPath : null;
  removeLegacyIfIdNamedExists(folder, id, slot, folderRel);
  const preferredExists = fs.existsSync(preferredPath);
  const legacyExists = fs.existsSync(legacyPath);
  if (preferredExists) return preferredPath;
  if (legacyExists) return legacyPath;
  return null;
}

export function attachmentsDir(node: Pick<MindPlanNode, "id" | "type">): string {
  return path.join(entityDir(node), ATTACHMENTS_DIR);
}

function nextAttachmentsDir(node: Pick<MindPlanNode, "id" | "type">): string {
  return path.join(entityDir(node), NEXT_ATTACHMENTS_DIR);
}

/** Read `state:` from a next-slot file without requiring a pipeline state. */
function readNextFileState(node: Pick<MindPlanNode, "id" | "type">): string | null {
  const file = markdownPath(node, "next");
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
    const raw = readFileRetry(file);
    const parsed = parseFrontmatter(raw);
    return parsed?.scalars.state ?? null;
  } catch {
    return null;
  }
}

/**
 * True when the next file is a `state: mirror` twin a release before 0.8.0 left beside a shipped
 * node. It is not a revision (discover does not set `node.next`); upgrade_project removes it.
 */
export function isLegacyMirror(node: Pick<MindPlanNode, "id" | "type">): boolean {
  const state = readNextFileState(node);
  return state === "mirror";
}

/** Delete the next file and next-attachments/ (a leftover mirror twin's: retire, force_unship, open_next, upgrade). */
function deleteNextSlotFiles(node: Pick<MindPlanNode, "id" | "type">): string[] {
  const removed: string[] = [];
  const nextFile = markdownPath(node, "next");
  if (fs.existsSync(nextFile)) {
    unlinkRetry(nextFile);
    removed.push(markdownRelativePath(node, "next"));
  }
  const nextAtt = nextAttachmentsDir(node);
  if (fs.existsSync(nextAtt)) {
    const dirRel = `${entityRelativePath(node)}/${NEXT_ATTACHMENTS_DIR}`;
    // List every file the removal deletes (e.g. `.gitkeep`), not only the folder.
    const walk = (abs: string, rel: string): void => {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        const childRel = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel);
        else removed.push(childRel);
      }
    };
    walk(nextAtt, dirRel);
    notePlanWrite(nextAtt);
    fs.rmSync(nextAtt, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES });
    removed.push(dirRel);
  }
  return removed;
}

/**
 * Deletes a leftover `state: mirror` next file, and its `next-attachments/` when that holds
 * nothing but `.gitkeep` (a twin never had attachments of its own). Returns the paths deleted;
 * none when the next file is not a mirror.
 */
export function removeLegacyMirror(node: Pick<MindPlanNode, "id" | "type">): string[] {
  if (!isLegacyMirror(node)) return [];
  const nextAtt = nextAttachmentsDir(node);
  const onlyKeep =
    !fs.existsSync(nextAtt) || fs.readdirSync(nextAtt).every((name) => name === ".gitkeep");
  if (onlyKeep) return deleteNextSlotFiles(node);
  unlinkRetry(markdownPath(node, "next"));
  return [markdownRelativePath(node, "next")];
}

/** Lists filenames in the entity's attachments/ folder (non-recursive). */
export function listAttachments(node: Pick<MindPlanNode, "id" | "type">): string[] {
  const dir = attachmentsDir(node);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== ".gitkeep")
    .map((e) => e.name)
    .sort();
}

export function projectRoot(): string {
  return resolveProjectRoot();
}

/** Creates /mindplan, top-level type directories, and components/ if missing. */
export function ensureDirectories(): void {
  fs.mkdirSync(mindplanRoot(), { recursive: true });
  for (const dir of Object.values(TYPE_DIRS)) {
    fs.mkdirSync(path.join(mindplanRoot(), dir), { recursive: true });
  }
  const componentsDir = path.join(mindplanRoot(), COMPONENTS_DIR);
  fs.mkdirSync(componentsDir, { recursive: true });
  const keep = path.join(componentsDir, ".gitkeep");
  if (!fs.existsSync(keep)) {
    writeFileRetry(keep, "");
  }
}

function ensureEntityDir(node: Pick<MindPlanNode, "id" | "type">): void {
  ensureDirectories();
  fs.mkdirSync(entityDir(node), { recursive: true });
  fs.mkdirSync(attachmentsDir(node), { recursive: true });
}

export type ParsedFrontmatter = {
  scalars: Record<string, string>;
  arrays: Record<EdgeField, string[]>;
  implements: string[];
  /** Test files that verify the node (slot-independent). */
  tests: string[];
  /** Search aliases (slot-independent); stored JSON-quoted, decoded here. */
  aliases: string[];
  /** Planned edges of a graph before migration level 5, one `<change> <type> <target>` item each. */
  planned: LegacyPlannedEdge[];
  /** Files the slot's revision adds in another node's claimed folder. */
  attributed: string[];
};

/** A `planned:` item of a graph before migration level 5 (the level-5 migration converts it). */
export type LegacyPlannedEdge = { change: string; type: RevisionEdgeType; target: string };

/** One `planned:` item: `<change> <edge_type> <target>`; null when it does not parse. */
function parsePlannedItem(item: string): LegacyPlannedEdge | null {
  const [change, type, target, ...rest] = item.trim().split(/\s+/);
  if (rest.length > 0 || !change || !target) return null;
  if (!(REVISION_EDGE_TYPES as readonly string[]).includes(type)) return null;
  return { change, type: type as RevisionEdgeType, target };
}

/** The raw block-list items of one named list in frontmatter lines (inline lists are not used for these). */
function rawNamedListItems(inner: string, field: string): string[] {
  const lines = inner.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`${field}:`));
  if (start < 0) return [];
  const items: string[] = [];
  for (let i = start + 1; i < lines.length && /^\s+-\s+/.test(lines[i]); i++) {
    items.push(lines[i].replace(/^\s+-\s+/, "").trim());
  }
  return items;
}

function isListField(key: string): key is ListField {
  return (LIST_FIELDS as readonly string[]).includes(key);
}

/** A frontmatter value as written: a JSON-quoted string decoded, anything else verbatim. */
export function unquote(value: string): string {
  if (!value.startsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return value;
  }
}

/**
 * The one frontmatter scanner: the lines inside a `---` block into scalars (a JSON-quoted value
 * decoded) and the lists `isList` names, written as a block (`key:` then `  - item` lines) or
 * inline (`key: [a, b]`). List items stay raw: trimmed, inline ones stripped of their quotes, not
 * decoded. A key `isList` does not name is a scalar.
 */
export function scanFrontmatter(
  inner: string,
  isList: (key: string) => boolean
): { scalars: Record<string, string>; lists: Record<string, string[]> } {
  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const lines = inner.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const keyOnly = line.match(/^(\w+):\s*$/);
    if (keyOnly && isList(keyOnly[1])) {
      const items: string[] = [];
      i++;
      while (i < lines.length && /^\s+-\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s+-\s+/, "").trim());
        i++;
      }
      lists[keyOnly[1]] = items;
      continue;
    }
    const inlineArray = line.match(/^(\w+):\s*\[(.*)\]\s*$/);
    if (inlineArray && isList(inlineArray[1])) {
      const items = inlineArray[2].trim();
      lists[inlineArray[1]] = items
        ? items.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
        : [];
      i++;
      continue;
    }
    const scalar = line.match(/^(\w+):\s*(.*)$/);
    if (scalar) scalars[scalar[1]] = unquote(scalar[2].trim());
    i++;
  }
  return { scalars, lists };
}

/** Parses YAML frontmatter scalars and MCP edge / implements array fields. */
export function parseFrontmatter(raw: string): ParsedFrontmatter | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const { scalars, lists } = scanFrontmatter(match[1], isListField);
  const list = (field: ListField): string[] => lists[field] ?? [];
  const arrays = Object.fromEntries(EDGE_FIELDS.map((f) => [f, list(f)])) as Record<EdgeField, string[]>;
  return {
    scalars,
    arrays,
    implements: list("implements"),
    tests: list("tests"),
    aliases: list("aliases").map(unquote),
    planned: list("planned").map(parsePlannedItem).filter((e): e is LegacyPlannedEdge => e !== null),
    attributed: list("attributed"),
  };
}

function stripListFieldLines(inner: string): string {
  const lines = inner.split(/\r?\n/);
  const result: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (/^(belongs_to|depends_on|exposes|leads_to|affects|mounts|implements):/.test(lines[i])) {
      i++;
      while (i < lines.length && /^\s+-\s+/.test(lines[i])) i++;
      continue;
    }
    result.push(lines[i]);
    i++;
  }
  return result.join("\n").replace(/\n+$/, "");
}

function formatEdgeFieldLines(arrays: Partial<Record<EdgeField, string[]>>): string {
  const parts: string[] = [];
  for (const field of EDGE_FIELDS) {
    const ids = arrays[field];
    if (!ids || ids.length === 0) continue;
    parts.push(`${field}:`);
    for (const id of ids) parts.push(`  - ${id}`);
  }
  return parts.join("\n");
}

function formatImplementsLines(entries: string[]): string {
  if (entries.length === 0) return "";
  const parts = ["implements:"];
  for (const e of entries) parts.push(`  - ${e}`);
  return parts.join("\n");
}

/** A list field written by name and kept verbatim by rewriters that do not know it. */
type NamedListField = "added_claims" | "tests" | "aliases" | "planned" | "attributed" | "split_into";

/** Removes one named list field (`added_claims`, `tests`, `aliases`, …) and its items from frontmatter lines. */
function stripNamedListLines(inner: string, field: NamedListField): string {
  const lines = inner.split(/\r?\n/);
  const result: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].startsWith(`${field}:`)) {
      i++;
      while (i < lines.length && /^\s+-\s+/.test(lines[i])) i++;
      continue;
    }
    result.push(lines[i]);
    i++;
  }
  return result.join("\n").replace(/\n+$/, "");
}

function formatNamedListLines(field: NamedListField, entries: string[]): string {
  if (entries.length === 0) return "";
  // Aliases are free text (spaces, colons, other scripts), so each is a JSON string.
  const item = (e: string) => (field === "aliases" ? JSON.stringify(e) : e);
  return [`${field}:`, ...entries.map((e) => `  - ${item(e)}`)].join("\n");
}


/** Rewrites one named list in a `---` fenced frontmatter block (removed when empty). */
function replaceNamedListInFence(
  fence: string,
  field: NamedListField,
  entries: string[]
): string {
  const match = fence.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)$/);
  if (!match) return fence;
  const nl = match[1].endsWith("\r\n") ? "\r\n" : "\n";
  const inner = stripNamedListLines(match[2], field);
  const lines = formatNamedListLines(field, entries);
  const rebuilt = lines ? `${inner}\n${lines}` : inner;
  return `${match[1]}${rebuilt.replace(/\r?\n/g, nl)}${match[3]}`;
}

function stripEdgeFieldLines(inner: string): string {
  return stripListFieldLines(inner);
}



function parseNodeFromFrontmatter(
  folderId: string,
  expectedType: NodeType,
  contextFile: string
): MindPlanNode {
  const raw = readFileRetry(contextFile);
  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    throw new Error(
      `Blocked: current file for "${folderId}" has no YAML frontmatter (expected at ${contextFile}).`
    );
  }
  const fm = parsed.scalars;
  const id = fm.id ?? folderId;
  const type = fm.type as NodeType;
  if (id !== folderId) {
    throw new Error(
      `Blocked: folder "${folderId}" does not match frontmatter id "${id}" in ${contextFile}.`
    );
  }
  if (!NODE_TYPES.includes(type)) {
    // Journey is the pre-level-3 name of Capability; upgrade_project rewrites it in place.
    if (fm.type === "Journey") {
      throw new Error(
        `Blocked: type "Journey" in ${contextFile} is the old name of Capability. Call upgrade_project, which rewrites it, then commit the upgrade on its own.`
      );
    }
    throw new Error(`Blocked: invalid type "${fm.type}" in ${contextFile}.`);
  }
  if (type !== expectedType) {
    throw new Error(
      `Blocked: frontmatter type "${type}" does not match directory type "${expectedType}" for "${folderId}".`
    );
  }
  if (!fm.state || !fm.created_at || !fm.updated_at) {
    throw new Error(
      `Blocked: current frontmatter for "${folderId}" must include state, created_at, and updated_at.`
    );
  }
  const node: MindPlanNode = {
    id,
    type,
    title: fm.title ?? "",
    description: fm.description ?? "",
    state: fm.state as MindPlanNode["state"],
    created_at: fm.created_at,
    updated_at: fm.updated_at,
  };
  const ownRules = splitNodeRules(raw).rules;
  if (ownRules) node.rules = ownRules;
  const ownDecisions = parseDecisions(splitNodeDecisions(raw).section);
  if (ownDecisions.length > 0) node.decisions = ownDecisions;
  if (fm.shipped_at) node.shipped_at = fm.shipped_at;
  if (fm.change) node.change = fm.change;
  if (fm.change_ref) node.change_ref = fm.change_ref;
  if (fm.severity && (BUG_SEVERITIES as readonly string[]).includes(fm.severity)) {
    node.severity = fm.severity as BugSeverity;
  }
  if (parsed.arrays.belongs_to.length > 0) node.belongs_to = [...parsed.arrays.belongs_to];
  if (parsed.arrays.depends_on.length > 0) node.depends_on = [...parsed.arrays.depends_on];
  if (parsed.arrays.exposes.length > 0) node.exposes = [...parsed.arrays.exposes];
  if (parsed.arrays.leads_to.length > 0) node.leads_to = [...parsed.arrays.leads_to];
  if (parsed.arrays.mounts.length > 0) node.mounts = [...parsed.arrays.mounts];
  if (parsed.arrays.affects.length > 0) node.affects = [...parsed.arrays.affects];
  if (parsed.implements.length > 0) node.implements = [...parsed.implements];
  if (parsed.tests.length > 0) node.tests = [...parsed.tests];
  if (parsed.aliases.length > 0) node.aliases = [...parsed.aliases];
  if (parsed.attributed.length > 0) node.attributed = [...parsed.attributed];
  if (fm.role) {
    if (!isFoundationRole(fm.role)) {
      throw new Error(
        `Blocked: invalid Foundation role "${fm.role}" in ${contextFile}. ` +
          `Allowed: assembler, infra, design-system, adapter.`
      );
    }
    node.role = fm.role;
  }
  return node;
}

export type NodeFolder = FolderRef & { id: string; type: NodeType };

/**
 * Every folder under a type folder of `<root>/mindplan/` (one per node type, `typeDir`), read from
 * disk only: `{ id, type, abs, rel }` (`rel` is repo-relative, posix), in NODE_TYPES order then
 * directory order. A folder need not hold a live file. A missing or unreadable type folder is skipped.
 */
export function listNodeFolders(root: string): NodeFolder[] {
  const out: NodeFolder[] = [];
  for (const type of NODE_TYPES) {
    const dirName = TYPE_DIRS[type];
    const typePath = path.join(root, MINDPLAN_DIR, dirName);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(typePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      out.push({
        id: entry.name,
        type,
        abs: path.join(typePath, entry.name),
        rel: path.posix.join(MINDPLAN_DIR, dirName, entry.name),
      });
    }
  }
  return out;
}

let cachedParserVersion: string | null = null;

/**
 * Identity of the parser the graph cache keys its rows on: the package version plus a hash of the
 * built modules that shape a record, so a rebuild of a source checkout (same version, changed
 * parser) never serves records the old build parsed.
 */
export function parserVersion(): string {
  if (cachedParserVersion === null) {
    const h = createHash("sha1");
    for (const rel of [
      "./store.js",
      "./revisions.js",
      "./decisions-store.js",
      "../f-domain-model/types.js",
      "../f-revision-model/revision.js",
      "../f-source-index/claims.js",
      "../f-graph-cache/cache.js",
    ]) {
      try {
        h.update(fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url))));
      } catch {
        h.update(`<missing ${rel}>`);
      }
    }
    cachedParserVersion = `${packageVersion()}+${h.digest("hex").slice(0, 12)}`;
  }
  return cachedParserVersion;
}

/**
 * Assembles one node from its folder's <id>.mdx, its `decisions/*.md` (appended to the live
 * decisions), and its open revisions under `revisions/`; null when it has no live file. Exactly
 * one open revision fills `next` as the live-plus-revision view (`withRevision`); several leave it
 * unset. A legacy `<id>.next.mdx` is never read (the version gate sends it to upgrade_project).
 */
function parseNodeFolder(folder: NodeFolder): MindPlanNode | null {
  const currentFile = existingSlotFile(folder.abs, folder.id, "current", folder.rel);
  if (!currentFile) return null;
  const node = parseNodeFromFrontmatter(folder.id, folder.type, currentFile);
  const fileDecisions = readDecisionFiles(decisionsDir(folder.abs));
  if (fileDecisions.length > 0) node.decisions = [...(node.decisions ?? []), ...fileDecisions];
  const revisions = readRevisions(folder.abs, folder.id);
  if (revisions.length > 0) {
    if (!isPipelineNodeType(folder.type)) {
      throw new Error(
        `Blocked: revisions/ is only allowed for Foundations, Interactions, and Interfaces (found on ${folder.type} "${folder.id}").`
      );
    }
    // A revision whose live node moved outside the server (a merge) reads as stale (SPEC §4.5).
    const live = liveSideOf(node, splitContext(readFileRetry(currentFile))?.body ?? "");
    for (const r of revisions) markStaleOnRead(r.revision, live);
    node.open_revisions = revisions.map((r) => r.revision);
    syncNextView(node);
  }
  return node;
}

/**
 * Scans territory folders and assembles nodes, re-parsing only folders the graph cache cannot
 * vouch for (`f-graph-cache`). Returned records are the caller's to mutate.
 */
export function discoverNodes(): MindPlanNode[] {
  if (!fs.existsSync(mindplanRoot())) return [];
  const folders: NodeFolder[] = listNodeFolders(projectRoot());
  const cache = graphCacheFor(projectRoot(), parserVersion());
  const nodes = cache
    ? cache.load(folders, parseNodeFolder, MINDPLAN_DIR)
    : folders.map(parseNodeFolder).filter((n): n is MindPlanNode => n !== null);
  return nodes.sort((a, b) => a.id.localeCompare(b.id));
}

/** Expands outgoing edge arrays on nodes into flat edge triples (live/current edges only). */
export function discoverEdges(nodes: MindPlanNode[]): MindPlanEdge[] {
  const edges: MindPlanEdge[] = [];
  for (const node of nodes) {
    if (node.belongs_to) {
      for (const target of node.belongs_to) {
        edges.push({ source: node.id, target, type: "belongs_to" });
      }
    }
    if (node.depends_on) {
      for (const target of node.depends_on) {
        edges.push({ source: node.id, target, type: "depends_on" });
      }
    }
    if (node.exposes) {
      for (const target of node.exposes) {
        edges.push({ source: node.id, target, type: "exposes" });
      }
    }
    if (node.leads_to) {
      for (const target of node.leads_to) {
        edges.push({ source: node.id, target, type: "leads_to" });
      }
    }
    if (node.mounts) {
      for (const target of node.mounts) {
        edges.push({ source: node.id, target, type: "mounts" });
      }
    }
    if (node.affects) {
      for (const target of node.affects) {
        edges.push({ source: node.id, target, type: "affects" });
      }
    }
  }
  return edges.sort((a, b) => {
    const ka = `${a.source}:${a.type}:${a.target}`;
    const kb = `${b.source}:${b.type}:${b.target}`;
    return ka.localeCompare(kb);
  });
}

export function loadGraph(): MindPlanGraph {
  const nodes = discoverNodes();
  return { version: GRAPH_VERSION, nodes, edges: discoverEdges(nodes) };
}

/** Whether the last graph load of this root read at least one folder and re-parsed none (every node came from the graph cache); null without a cache. */
export function lastGraphLoadFromCache(): boolean | null {
  const cache = graphCacheFor(projectRoot(), parserVersion());
  if (!cache) return null;
  return cache.lastStats.folders > 0 && cache.lastStats.parsed === 0;
}

/** Returns { id, type } if a territory folder exists for this id. */
export function findNodeRef(id: string): Pick<MindPlanNode, "id" | "type"> {
  for (const [dirName, nodeType] of Object.entries(DIR_TO_TYPE)) {
    const folder = path.join(mindplanRoot(), dirName, id);
    const currentFile = existingSlotFile(
      folder,
      id,
      "current",
      path.posix.join(MINDPLAN_DIR, dirName, id)
    );
    if (currentFile) {
      return { id, type: nodeType };
    }
  }
  throw new Error(`Blocked: node "${id}" does not exist in mindplan territory.`);
}

export function nodeExists(id: string): boolean {
  for (const dirName of Object.values(TYPE_DIRS)) {
    const folder = path.join(mindplanRoot(), dirName, id);
    if (
      existingSlotFile(folder, id, "current", path.posix.join(MINDPLAN_DIR, dirName, id))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The file a slot reads: `current` is the live file; `next` is the open revision's
 * `revisions/<change>/<id>.mdx` that the node's `next` view stands for (`withRevision`, or the
 * loader's single-revision view). Blocked when slot `next` has no such view.
 */
export function slotFilePath(node: Pick<MindPlanNode, "id" | "type">, slot: TerritorySlot): string {
  if (slot === "current") return markdownPath(node, "current");
  const viewChange = (node as Partial<MindPlanNode>).next?.change;
  if (!viewChange || !(node as Partial<MindPlanNode>).open_revisions?.some((r) => r.change === viewChange)) {
    throw new Error(`Blocked: node "${node.id}" has no open revision to read the next slot from.`);
  }
  return revisionMarkdownPath(node, viewChange);
}

/** Absolute path of the open revision file of `change`: `<node folder>/revisions/<change>/<id>.mdx`. */
export function revisionMarkdownPath(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return path.join(entityDir(node), "revisions", change, liveMdxFilename(node.id));
}

export function readMarkdown(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): string {
  const file = slotFilePath(node, slot);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Blocked: ${slot} file not found for node "${node.id}" (expected at ${file}).`
    );
  }
  return readFileRetry(file);
}

/** Full text of the node's open revision file of `change`. Throws when it is missing. */
export function readRevisionMarkdown(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return readFileRetry(revisionMarkdownPath(node, change));
}

/**
 * Body reader for search (section headings): `readMarkdown`, plus a `stamp` so a search re-reads a
 * body edited outside MCP even when its frontmatter is unchanged: the graph cache's content key for
 * a node it loaded (no file access), else the slot file's size and mtime. `revision` reads an open
 * revision's file, so every revision's headings are indexed the same way on every path (orient,
 * the write refresh, the server warm-up).
 */
export function territoryBodyReader(): ((
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot
) => string) & {
  stamp: (node: Pick<MindPlanNode, "id" | "type">, slot: TerritorySlot) => string;
  revision: (node: Pick<MindPlanNode, "id" | "type">, change: string) => string;
} {
  const read = (node: Pick<MindPlanNode, "id" | "type">, slot: TerritorySlot) => readMarkdown(node, slot);
  return Object.assign(read, {
    stamp: (node: Pick<MindPlanNode, "id" | "type">, slot: TerritorySlot) => {
      const key = graphCacheFor(projectRoot(), parserVersion())?.contentKey(node as MindPlanNode);
      if (key) return key;
      const st = fs.statSync(slotFilePath(node, slot));
      return `${st.size}:${st.mtimeMs}`;
    },
    revision: (node: Pick<MindPlanNode, "id" | "type">, change: string) => readRevisionMarkdown(node, change),
  });
}

export function writeMarkdown(
  node: Pick<MindPlanNode, "id" | "type">,
  content: string,
  slot: TerritorySlot = "current"
): void {
  ensureEntityDir(node);
  const file = markdownPath(node, slot);
  if (slot === "next" && fs.existsSync(file)) {
    const state = readNextFileState(node);
    if (state === "mirror") {
      throw new Error(
        `Blocked: "${node.id}" has a leftover mirror next file, not an open revision. ` +
          `Call upgrade_project to remove it, or call open_next first.`
      );
    }
  }
  writeTerritoryFile(file, content);
}

/** Requires a territory MDX file with parseable YAML frontmatter for mutations. */
function requireMutableFrontmatter(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot
): { file: string; raw: string; fence: string; inner: string } {
  const file = markdownPath(node, slot);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Blocked: ${slot} file not found for node "${node.id}" (expected at ${file}).`
    );
  }
  const raw = readFileRetry(file);
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    throw new Error(
      `Blocked: ${slot} file for "${node.id}" has no YAML frontmatter; cannot mutate graph state.`
    );
  }
  return { file, raw, fence: match[0], inner: match[1] };
}

/** Patches server-owned state fields in `<id>.mdx` or `<id>.next.mdx` frontmatter. */
export function patchFrontmatter(
  node: Pick<MindPlanNode, "id" | "type" | "state" | "updated_at" | "shipped_at">,
  slot: TerritorySlot = "current",
  opts?: { clearShippedAt?: boolean }
): void {
  const { file, raw, fence } = requireMutableFrontmatter(node, slot);

  let patched = fence
    .replace(/^state:.*$/m, `state: ${node.state}`)
    .replace(/^updated_at:.*$/m, `updated_at: ${node.updated_at}`);

  if (slot === "current") {
    if (opts?.clearShippedAt) {
      patched = patched.replace(/\r?\nshipped_at:.*$/m, "");
    } else if (node.shipped_at) {
      if (/^shipped_at:/m.test(patched)) {
        patched = patched.replace(/^shipped_at:.*$/m, `shipped_at: ${node.shipped_at}`);
      } else {
        patched = patched.replace(/^(state:.*)$/m, `$1\nshipped_at: ${node.shipped_at}`);
      }
    }
  }

  if (patched !== fence) {
    writeTerritoryFile(file, raw.replace(fence, () => patched));
  }
}

/** Patches MCP-owned outgoing edge arrays in `<id>.mdx` or `<id>.next.mdx` frontmatter. */
export function patchFrontmatterEdges(
  node: Pick<MindPlanNode, "id" | "type">,
  edges: Partial<Record<EdgeField, string[]>>,
  updated_at: string,
  slot: TerritorySlot = "current"
): void {
  const { file, raw, fence, inner: rawInner } = requireMutableFrontmatter(node, slot);

  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    throw new Error(
      `Blocked: ${slot} file for "${node.id}" has unreadable YAML frontmatter; cannot mutate edges.`
    );
  }

  const merged: Record<EdgeField, string[]> = {
    belongs_to: edges.belongs_to ?? parsed.arrays.belongs_to,
    depends_on: edges.depends_on ?? parsed.arrays.depends_on,
    exposes: edges.exposes ?? parsed.arrays.exposes,
    leads_to: edges.leads_to ?? parsed.arrays.leads_to,
    affects: edges.affects ?? parsed.arrays.affects,
    mounts: edges.mounts ?? parsed.arrays.mounts,
  };

  let inner = stripEdgeFieldLines(rawInner);
  inner = inner.replace(/^updated_at:.*$/m, `updated_at: ${updated_at}`);

  const edgeLines = formatEdgeFieldLines(merged);
  const implLines = formatImplementsLines(parsed.implements);
  const extras = [edgeLines, implLines].filter(Boolean).join("\n");
  const rebuiltInner = extras ? `${inner}\n${extras}` : inner;
  const rebuilt = `---\n${rebuiltInner}\n---`;
  writeTerritoryFile(file, raw.replace(fence, () => rebuilt));
}

/** Resolves which territory slot receives edge mutations for pipeline nodes. */
export function edgeWriteSlot(node: MindPlanNode, edgeType: EdgeType): TerritorySlot {
  if (
    node.next &&
    isPipelineNodeType(node.type) &&
    (edgeType === "belongs_to" ||
      edgeType === "depends_on" ||
      edgeType === "exposes" ||
      edgeType === "leads_to" ||
      edgeType === "mounts")
  ) {
    return "next";
  }
  return "current";
}

/** What a contract write to one node's frontmatter reports: whether it sent a `ready` slot back to `draft`. */
export type FrontmatterWrite = { readinessReset: boolean };

/** Appends a target id to the source node's outgoing edge array for edge_type. */
export function addEdgeToFrontmatter(
  node: MindPlanNode,
  edgeType: EdgeType,
  targetId: string
): FrontmatterWrite {
  const slot = edgeWriteSlot(node, edgeType);
  const raw = readMarkdown(node, slot);
  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    throw new Error(
      `Blocked: ${slot} file for "${node.id}" has unreadable YAML frontmatter; cannot add ${edgeType} edge.`
    );
  }

  const field = edgeType as EdgeField;
  const current = [...parsed.arrays[field]];
  if (!current.includes(targetId)) current.push(targetId);
  const now = new Date().toISOString();
  patchFrontmatterEdges(node, { [field]: current }, now, slot);
  return { readinessReset: demoteReadySlot(node, slot) };
}

/** Removes target_id from all outgoing edge arrays on the source node (current and open evolution). */
export function removeEdgesFromFrontmatter(
  node: MindPlanNode,
  targetId: string
): FrontmatterWrite {
  const now = new Date().toISOString();
  for (const slot of ["current", "next"] as const) {
    // Only an open revision has a next slot to patch.
    if (slot === "next" && !node.next) continue;
    const raw = readMarkdown(node, slot);
    const parsed = parseFrontmatter(raw);
    if (!parsed) {
      throw new Error(
        `Blocked: ${slot} file for "${node.id}" has unreadable YAML frontmatter; cannot remove edges.`
      );
    }
    patchFrontmatterEdges(
      node,
      {
        belongs_to: parsed.arrays.belongs_to.filter((id) => id !== targetId),
        depends_on: parsed.arrays.depends_on.filter((id) => id !== targetId),
        exposes: parsed.arrays.exposes.filter((id) => id !== targetId),
        leads_to: parsed.arrays.leads_to.filter((id) => id !== targetId),
        affects: parsed.arrays.affects.filter((id) => id !== targetId),
        mounts: parsed.arrays.mounts.filter((id) => id !== targetId),
      },
      now,
      slot
    );
  }
  return { readinessReset: demoteReadySlot(node, node.next ? "next" : "current") };
}

/**
 * The `create_node` scaffold sections per type (SPEC §3.2), each with its placeholder text. The
 * shape gate reads the placeholders as stubs (`SCAFFOLD_PLACEHOLDER_MARKERS`, f-compiler-rules).
 */
export const SCAFFOLD_SECTIONS: Record<NodeType, [heading: string, placeholder: string][]> = {
  Capability: [["Overview", "_Say what the product does here, in domain language, and which behaviors belong inside it._"]],
  Foundation: [
    ["Purpose", "_Why the product needs this substrate: what would be duplicated or tangled without it._"],
    ["Contract", "_What this Foundation provides to the nodes that depend on it, and what it guarantees. Describe behavior, not files or functions._"],
    ["Acceptance Criteria", "_Checkable statements about what dependents can rely on._"],
  ],
  Interaction: [
    ["Purpose", "_The goal this behavior serves for its actor._"],
    ["Actor & Trigger", "_Who starts this behavior, and what starts it._"],
    ["Inputs & Outputs", "_What the behavior takes in and what it gives back._"],
    ["Behavior", "_What happens, in terms a stakeholder could check. No file names, functions, markup, or exact copy._"],
    ["Acceptance Criteria", "_Observable outcomes that prove the behavior works._"],
  ],
  Interface: [
    ["Purpose", "_Which actor enters the product here._"],
    ["Kind", "_Page, CLI, MCP, Webhook, Cron, or Script._"],
    ["Spec", "_How this entry point presents and routes the Interactions it exposes. It owns no behavior._"],
    ["Acceptance Criteria", "_Observable outcomes for an actor using this entry point._"],
  ],
  Bug: [
    ["Summary", "_One-line description of the defect._"],
    ["Repro Steps", "_Step one_"],
    ["Expected / Actual", "_What should happen, and what happens instead._"],
    ["Fix Checklist", "- [ ] Root cause identified\n- [ ] Fix implemented\n- [ ] Regression test added"],
  ],
};

/** Scaffolds an entity folder: `<id>.mdx` with the type's sections (SPEC §3.2). */
export function scaffoldEntity(
  node: Pick<MindPlanNode, "id" | "type" | "state" | "created_at" | "updated_at" | "role">,
  meta: Pick<MindPlanNode, "title" | "description">
): void {
  // Validate project config before any FS writes so invalid config cannot leave a partial node.
  loadProjectConfig();
  ensureEntityDir(node);
  const frontmatterLines = [
    "---",
    `id: ${node.id}`,
    `type: ${node.type}`,
    `title: ${JSON.stringify(meta.title)}`,
    `description: ${JSON.stringify(meta.description)}`,
    `state: ${node.state}`,
    `created_at: ${node.created_at}`,
    `updated_at: ${node.updated_at}`,
  ];
  if (node.type === "Foundation" && node.role) frontmatterLines.push(`role: ${node.role}`);
  frontmatterLines.push("---");
  const lines = [`# ${meta.title}`, "", meta.description, ""];
  for (const [heading, placeholder] of SCAFFOLD_SECTIONS[node.type]) lines.push(`## ${heading}`, "", placeholder, "");
  writeMarkdown(node, `${frontmatterLines.join("\n")}\n\n${lines.join("\n")}`, "current");
}

/**
 * Completion Check helper: returns the number of unchecked `[ ]` checkboxes
 * in `<id>.mdx` or `<id>.next.mdx`. Markdown checkboxes are `- [ ]` / `- [x]` list items.
 */
export function countUncheckedBoxes(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): number {
  return countCheckboxesInText(readMarkdown(node, slot)).unchecked;
}

/** Treat lone CR (open_next copies) and CRLF as line breaks. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Counts markdown task-list checkboxes in a territory body or full MDX string. A line inside a
 * fenced code block is example text, not a box: skipped, as the checklist parser skips it.
 */
export function countCheckboxesInText(text: string): {
  unchecked: number;
  checked: number;
} {
  const lines = withoutOwnedSections(normalizeNewlines(text)).split("\n");
  const fenced = fencedLines(lines);
  const normalized = lines.filter((_, i) => !fenced[i]).join("\n");
  // A not-applicable tick with no reason is not done.
  const emptyNa = normalized.match(/^[ \t]*[-*+][ \t]+\[[xX]\].*[ \t]—[ \t]+n\/a:[ \t]*$/gm)?.length ?? 0;
  const unchecked = (normalized.match(/^\s*[-*+]\s+\[ \]/gm)?.length ?? 0) + emptyNa;
  const checked = (normalized.match(/^\s*[-*+]\s+\[[xX]\]/gm)?.length ?? 0) - emptyNa;
  return { unchecked, checked };
}

/** True when there is at least one checkbox and none remain unchecked. */
export function isChecklistComplete(text: string): boolean {
  const { unchecked, checked } = countCheckboxesInText(text);
  return checked > 0 && unchecked === 0;
}

/** Sorted task-list labels, ignoring checked state. */
export function checkboxLabels(text: string): string[] {
  const labels: string[] = [];
  for (const line of withoutOwnedSections(normalizeNewlines(text)).split("\n")) {
    const match = line.match(/^\s*[-*+]\s+\[[ xX]\]\s+(.*)$/);
    if (match) labels.push(match[1].replace(/\s+—\s+(?:note|n\/a):.*$/, "").trim());
  }
  labels.sort();
  return labels;
}

const NODE_RULES_HEADING = "## Rules";
const NODE_RULES_HEADING_LINE = /^## Rules[ \t]*$/;
const SECTION_BREAK_LINE = /^#{1,2}[ \t]/;
const ATTACHMENTS_HEADING_LINE = /^## Attachments[ \t]*$/;

/**
 * Splits a territory body (or full MDX) into the body without the node `## Rules` section and the
 * section's trimmed text. The section runs from a `## Rules` line to the next level-1/2 heading or EOF.
 * Only the first section is read.
 */
export function splitNodeRules(text: string): { body: string; rules: string } {
  const lines = text.split("\n");
  const range = rulesSectionRange(lines);
  if (!range) return { body: text, rules: "" };
  const [start, end] = range;
  const rules = lines
    .slice(start + 1, end)
    .join("\n")
    .replace(/\r/g, "")
    .trim();
  return { body: [...lines.slice(0, start), ...lines.slice(end)].join("\n"), rules };
}

/** True when `text` contains a `## Rules` heading line. */
export function hasNodeRulesHeading(text: string): boolean {
  return text.split("\n").some((line) => NODE_RULES_HEADING_LINE.test(line.replace(/\r$/, "")));
}

/**
 * Inserts the `## Rules` section before `## Attachments` (else at the end). Empty `rules` returns the
 * body unchanged. `body` must not already contain a Rules section.
 */
export function joinNodeRules(body: string, rules: string): string {
  const text = rules.replace(/\r\n/g, "\n").trim();
  if (!text) return body;
  const nl = detectEol(body);
  const section = `${NODE_RULES_HEADING}\n\n${text}\n`.replace(/\n/g, nl);
  const lines = body.split("\n");
  const at = lines.findIndex((line) => ATTACHMENTS_HEADING_LINE.test(line.replace(/\r$/, "")));
  if (at === -1) {
    return `${body.replace(/\s+$/, "")}${nl}${nl}${section}`;
  }
  const before = lines.slice(0, at).join("\n").replace(/\s+$/, "");
  const after = lines.slice(at).join("\n");
  return `${before}${nl}${nl}${section}${nl}${after}`;
}

/** Throws unless `rules` can live in a `## Rules` section (a level-1/2 heading would end it). */
function assertValidNodeRules(rules: string): void {
  for (const line of rules.split(/\r?\n/)) {
    if (SECTION_BREAK_LINE.test(line) || /^#{1,2}$/.test(line.trim())) {
      throw new Error(
        `Blocked: rules text contains a level-1 or level-2 heading ("${line.trim()}"). ` +
          `Use plain text, lists, or level-3+ headings inside rules.`
      );
    }
  }
}

/** The node's own rules read from a territory file. */
export function readNodeRules(
  node: Pick<MindPlanNode, "id" | "type">,
  slot: TerritorySlot = "current"
): string {
  return splitNodeRules(readMarkdown(node, slot)).rules;
}

/**
 * The only writer of a node's `## Rules` section. Writes the live file and, when an evolution is
 * open, the same text into the next file. Frontmatter, state, and edges are untouched. Returns the slots written and repo-relative paths.
 */
export function writeNodeRules(
  node: MindPlanNode,
  rules: string
): { slots: TerritorySlot[]; paths: string[] } {
  if (isInactiveNode(node)) {
    throw new Error(
      `Blocked: "${node.id}" is ${node.state}; node rules cannot be written on a retired or closed node.`
    );
  }
  assertValidNodeRules(rules);
  const text = rules.replace(/\r\n/g, "\n").trim();
  // Rules live on the live file only: an open revision never carries them.
  const slots: TerritorySlot[] = ["current"];
  const paths: string[] = [];
  for (const slot of slots) {
    const raw = readMarkdown(node, slot);
    const match = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/);
    if (!match) {
      throw new Error(`Blocked: ${slot} file for "${node.id}" has no YAML frontmatter.`);
    }
    const stripped = splitNodeRules(match[2]).body;
    writeMarkdown(node, `${match[1]}${joinNodeRules(stripped, text)}`, slot);
    paths.push(markdownRelativePath(node, slot));
  }
  if (text) node.rules = text;
  else delete node.rules;
  return { slots, paths };
}

// ---------------------------------------------------------------------------
// Decisions section
// ---------------------------------------------------------------------------

const NODE_DECISIONS_HEADING = "## Decisions";
const NODE_DECISIONS_HEADING_LINE = /^## Decisions[ \t]*$/;

/**
 * A body with the Rules and Decisions sections removed: the editable body that checkbox counting,
 * labels, stale-text warnings, and node context read.
 */
export function withoutOwnedSections(text: string): string {
  return splitNodeDecisions(splitNodeRules(text).body).body;
}

/**
 * Splits a territory body (or full MDX) into the body without the `## Decisions` section and the
 * section's text (heading excluded, surrounding blank lines trimmed, CR removed). The section runs
 * from a `## Decisions` line to the next level-1/2 heading or EOF; as in `splitSections`, a heading
 * inside a fenced code block is code, not a boundary. Only the first section is read.
 */
export function splitNodeDecisions(text: string): { body: string; section: string } {
  const lines = text.split("\n");
  const range = decisionsSectionRange(lines);
  if (!range) return { body: text, section: "" };
  const [start, end] = range;
  const section = lines
    .slice(start + 1, end)
    .join("\n")
    .replace(/\r/g, "")
    .replace(/^\n+/, "")
    .replace(/\s+$/, "");
  return { body: [...lines.slice(0, start), ...lines.slice(end)].join("\n"), section };
}

/** True when `text` contains a `## Decisions` heading line. */
export function hasNodeDecisionsHeading(text: string): boolean {
  return text.split("\n").some((line) => NODE_DECISIONS_HEADING_LINE.test(line.replace(/\r$/, "")));
}

/**
 * Inserts the `## Decisions` section before `## Rules` when present, else before `## Attachments`,
 * else at the end, in the body's own line endings. An empty section returns the body unchanged.
 * `body` must not already contain a Decisions section.
 */
export function joinNodeDecisions(body: string, section: string): string {
  const text = section.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "");
  if (!text) return body;
  const nl = detectEol(body);
  const block = `${NODE_DECISIONS_HEADING}\n\n${text}\n`.replace(/\n/g, nl);
  const lines = body.split("\n");
  let at = lines.findIndex((line) => NODE_RULES_HEADING_LINE.test(line.replace(/\r$/, "")));
  if (at === -1) at = lines.findIndex((line) => ATTACHMENTS_HEADING_LINE.test(line.replace(/\r$/, "")));
  if (at === -1) return `${body.replace(/\s+$/, "")}${nl}${nl}${block}`;
  const before = lines.slice(0, at).join("\n").replace(/\s+$/, "");
  const after = lines.slice(at).join("\n");
  return `${before}${nl}${nl}${block}${nl}${after}`;
}

const DECISION_ENTRY_HEADING = /^###[ \t]+(\S+)[ \t]*$/;
const DECISION_FIELD_LINE = /^[-*][ \t]+([A-Za-z][A-Za-z ]*):[ \t]*(.*)$/;
const DECISION_ALTERNATIVE_LINE = /^[ \t]+[-*][ \t]+(.+)$/;

/**
 * Parses the `### <id>` entries of a Decisions section. Lines outside an entry, entries whose id
 * is not a decision id, and entries with no `Decision:` value are skipped. A field may wrap: a
 * non-blank line right below a `Decision:`, `Why:`, or `Consequences:` line (or an alternative)
 * that is not itself a field continues it, joined with one space. Unknown fields are ignored.
 */
export function parseDecisions(section: string): DecisionRecord[] {
  const out: DecisionRecord[] = [];
  let current: DecisionRecord | null = null;
  let inAlternatives = false;
  /** The value a wrapped line continues; null after a blank line or another field. */
  let wrapping: "decision" | "why" | "consequences" | "alternative" | null = null;
  for (const raw of section.replace(/\r/g, "").split("\n")) {
    const heading = raw.match(DECISION_ENTRY_HEADING);
    if (heading) {
      if (current?.decision) out.push(current);
      inAlternatives = false;
      wrapping = null;
      current = DECISION_ID_PATTERN.test(heading[1])
        ? { id: heading[1], decision: "", alternatives: [], why: "" }
        : null;
      continue;
    }
    if (!current) continue;
    const alternative = raw.match(DECISION_ALTERNATIVE_LINE);
    if (inAlternatives && alternative) {
      current.alternatives.push(alternative[1].trim());
      wrapping = "alternative";
      continue;
    }
    const field = raw.match(DECISION_FIELD_LINE);
    if (!field) {
      const more = raw.trim();
      if (!more) {
        wrapping = null;
        continue;
      }
      if (wrapping === "alternative" && current.alternatives.length > 0) {
        current.alternatives[current.alternatives.length - 1] += ` ${more}`;
      } else if (wrapping === "decision" || wrapping === "why") {
        current[wrapping] = current[wrapping] ? `${current[wrapping]} ${more}` : more;
      } else if (wrapping === "consequences") {
        current.consequences = current.consequences ? `${current.consequences} ${more}` : more;
      } else {
        inAlternatives = false;
      }
      continue;
    }
    inAlternatives = false;
    wrapping = null;
    const value = field[2].trim();
    switch (field[1].toLowerCase()) {
      case "decision":
        current.decision = value;
        wrapping = "decision";
        break;
      case "alternatives":
        inAlternatives = true;
        if (value) {
          current.alternatives.push(value);
          wrapping = "alternative";
        }
        break;
      case "why":
        current.why = value;
        wrapping = "why";
        break;
      case "consequences":
        if (value) current.consequences = value;
        wrapping = "consequences";
        break;
      case "supersedes":
        if (value) current.supersedes = value;
        break;
      case "change":
        if (value) current.change = value;
        break;
      case "date":
        if (value) current.date = value;
        break;
    }
  }
  if (current?.decision) out.push(current);
  return out;
}

/** A value as one line: line breaks (and the space around them) collapse to one space, trimmed. */
export function oneLineValue(value: string): string {
  return value.replace(/\s*\r?\n\s*/g, " ").trim();
}

/** One `### <id>` entry with LF line endings and no trailing newline. */
export function formatDecisionEntry(record: DecisionRecord): string {
  const lines = [
    `### ${record.id}`,
    "",
    `- Decision: ${oneLineValue(record.decision)}`,
    "- Alternatives:",
    ...record.alternatives.map((a) => `  - ${oneLineValue(a)}`),
    `- Why: ${oneLineValue(record.why)}`,
  ];
  if (record.consequences) lines.push(`- Consequences: ${oneLineValue(record.consequences)}`);
  if (record.supersedes) lines.push(`- Supersedes: ${record.supersedes}`);
  if (record.change) lines.push(`- Change: ${record.change}`);
  if (record.date) lines.push(`- Date: ${record.date}`);
  return lines.join("\n");
}

/**
 * Splits raw territory MDX into YAML frontmatter block, the newline after its closing `---` plus
 * every blank line below it (`separator`), and body, which starts at its first text.
 * `frontmatter + separator + body` is the raw text.
 */
export function splitContext(
  raw: string
): { frontmatter: string; separator: string; body: string } | null {
  const match = raw.match(/^(---\r?\n[\s\S]*?\r?\n---)((?:[ \t]*\r?\n)*)([\s\S]*)$/);
  if (!match) return null;
  return { frontmatter: match[1], separator: match[2], body: match[3] };
}

/**
 * Puts exactly one blank line between the closing frontmatter fence and the body (none above an
 * empty body), in the frontmatter's line endings. Text without frontmatter is returned unchanged.
 */
export function oneBlankLineBelowFrontmatter(raw: string): string {
  const split = splitContext(raw);
  if (!split) return raw;
  const eol = detectEol(split.frontmatter);
  return `${split.frontmatter}${split.body ? `${eol}${eol}` : eol}${split.body}`;
}

/** The one writer of node files: every write collapses runs of blank lines below the frontmatter. */
function writeTerritoryFile(file: string, raw: string): void {
  writeFileRetry(file, oneBlankLineBelowFrontmatter(raw));
}

/** Compact node summary for blast-radius / reachability payloads. */
export function summarizeGraphNode(n: MindPlanNode): {
  id: string;
  type: MindPlanNode["type"];
  state: MindPlanNode["state"];
  title: string;
} {
  return { id: n.id, type: n.type, state: n.state, title: n.title };
}

/** Authoritative graph slice for MCP read responses (excludes raw frontmatter duplication). */
export function nodeToRecord(node: MindPlanNode): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: node.id,
    type: node.type,
    state: node.state,
    title: node.title,
    description: node.description,
    created_at: node.created_at,
    updated_at: node.updated_at,
  };
  if (node.shipped_at) record.shipped_at = node.shipped_at;
  if (node.severity) record.severity = node.severity;
  if (node.role) record.role = node.role;
  if (node.belongs_to?.length) record.belongs_to = [...node.belongs_to];
  if (node.depends_on?.length) record.depends_on = [...node.depends_on];
  if (node.exposes?.length) record.exposes = [...node.exposes];
  if (node.leads_to?.length) record.leads_to = [...node.leads_to];
  if (node.mounts?.length) record.mounts = [...node.mounts];
  if (node.affects?.length) record.affects = [...node.affects];
  if (node.implements?.length) record.implements = [...node.implements];
  if (node.tests?.length) record.tests = [...node.tests];
  if (node.aliases?.length) record.aliases = [...node.aliases];
  if (node.attributed?.length) record.attributed = [...node.attributed];
  if (node.change) record.change = node.change;
  if (node.change_ref) record.change_ref = node.change_ref;
  if (node.next) {
    record.next = {
      state: node.next.state,
      title: node.next.title,
      description: node.next.description,
      updated_at: node.next.updated_at,
      ...(node.next.opened_at ? { opened_at: node.next.opened_at } : {}),
      ...(node.next.belongs_to?.length ? { belongs_to: [...node.next.belongs_to] } : {}),
      ...(node.next.depends_on?.length ? { depends_on: [...node.next.depends_on] } : {}),
      ...(node.next.exposes?.length ? { exposes: [...node.next.exposes] } : {}),
      ...(node.next.leads_to?.length ? { leads_to: [...node.next.leads_to] } : {}),
      ...(node.next.mounts?.length ? { mounts: [...node.next.mounts] } : {}),
      ...(node.next.implements?.length ? { implements: [...node.next.implements] } : {}),
      ...(node.next.attributed?.length ? { attributed: [...node.next.attributed] } : {}),
      ...(node.next.role ? { role: node.next.role } : {}),
      ...(node.next.change ? { change: node.next.change } : {}),
      ...(node.next.change_ref ? { change_ref: node.next.change_ref } : {}),
      ...(node.next.why ? { why: node.next.why } : {}),
      ...(node.next.live_changed?.length ? { live_changed: [...node.next.live_changed] } : {}),
    };
  }
  return record;
}

export type PatchNodeTerritoryInput = {
  title?: string;
  description?: string;
  body?: string;
  /** Foundation role — same slot rules as title/description. */
  role?: FoundationRole;
  toggle_checkboxes?: CheckboxToggle[];
  /** Append unticked items to the slot's Atomic Ops (ids unique per slot). */
  add_checklist_items?: NewChecklistItem[];
  /** Set (or clear with "") the change id of this slot. Grouping metadata, not contract. */
  change?: string;
  /** Set (or clear with "") the branch or PR reference of this slot's change. */
  change_ref?: string;
  /** Replace the text under one `## heading` (heading line kept, other sections untouched). */
  section?: { heading: string; text: string };
  /**
   * Replace one exact text occurrence in the body (`all` replaces every occurrence), or a list of
   * them applied in order (`replaceEachInBody`).
   */
  replace?: ReplaceSpec | ReplaceSpec[];
  /** Override default slot selection. */
  slot?: TerritorySlot;
  /**
   * Called with the slot's body (owned sections left out) before and after every edit of the
   * call, before anything is written; throwing Blocks the whole write.
   */
  checkBody?: (before: string, after: string) => void;
};

export function normalizeHeadingName(heading: string): string {
  return heading.replace(/^\s*##\s*/, "").trim();
}

/** The level-2 heading named `heading` (case-insensitive); Blocked when missing, listing the sections. */
function findSectionHeading(
  headings: { index: number; name: string }[],
  heading: string
): { index: number; name: string } {
  const name = normalizeHeadingName(heading);
  if (!name) throw new Error('Blocked: section requires a heading such as "## Purpose".');
  const hit = headings.find((h) => h.name.toLowerCase() === name.toLowerCase());
  if (!hit) {
    throw new Error(
      `Blocked: no "## ${name}" section in territory body. ` +
        `Sections: ${headings.map((h) => `"## ${h.name}"`).join(", ") || "(none)"}.`
    );
  }
  return hit;
}

/** The text under one level-2 heading (heading line excluded, surrounding blank lines trimmed); Blocked when missing. */
export function readSectionFromBody(body: string, heading: string): string {
  const lines = body.split(/\r?\n/);
  const headings = levelTwoHeadings(lines);
  const hit = findSectionHeading(headings, heading);
  const nextHeading = headings.find((h) => h.index > hit.index);
  return lines
    .slice(hit.index + 1, nextHeading ? nextHeading.index : lines.length)
    .join(detectEol(body))
    .replace(/^(\r?\n)+/, "")
    .replace(/(\r?\n)+$/, "");
}

/** Replaces the content under one level-2 heading; Blocked when the heading is missing. */
export function replaceSectionInBody(
  body: string,
  heading: string,
  text: string
): string {
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);
  const headings = levelTwoHeadings(lines);
  const hit = findSectionHeading(headings, heading);
  const nextHeading = headings.find((h) => h.index > hit.index);
  const end = nextHeading ? nextHeading.index : lines.length;
  const replacement = text.replace(/^(\r?\n)+/, "").replace(/(\r?\n)+$/, "").split(/\r?\n/);
  const out = [
    ...lines.slice(0, hit.index + 1),
    "",
    ...replacement,
    ...(nextHeading ? [""] : []),
    ...lines.slice(end),
    ...(nextHeading ? [] : [""]),
  ];
  return out.join(eol);
}

// ---------------------------------------------------------------------------
// Atomic Ops: a ledger of unshipped slots only
// ---------------------------------------------------------------------------

/** Headings of a pipeline node's Atomic Ops section; a Foundation may call it Checklist. Bugs have none here. */
function atomicOpsHeadings(type: NodeType): string[] {
  if (type === "Foundation") return ["Atomic Ops", "Checklist"];
  if (type === "Interaction" || type === "Interface") return ["Atomic Ops"];
  return [];
}

/** The scaffold's default checklist lines for a pipeline node (empty for a Capability or a Bug). */
export function defaultAtomicOps(_type: NodeType): string[] {
  return [];
}

/** Line ranges `[start, end)` of every Atomic Ops section in `lines`, in order. */
function atomicOpsRanges(lines: string[], type: NodeType): [number, number][] {
  const names = atomicOpsHeadings(type).map((n) => n.toLowerCase());
  if (names.length === 0) return [];
  const headings = levelTwoHeadings(lines);
  const ranges: [number, number][] = [];
  headings.forEach((h, i) => {
    if (!names.includes(h.name.toLowerCase())) return;
    ranges.push([h.index, i + 1 < headings.length ? headings[i + 1].index : lines.length]);
  });
  return ranges;
}

/** `lines` without the `[start, end)` ranges. */
function withoutRanges(lines: string[], ranges: [number, number][]): string[] {
  return lines.filter((_, i) => !ranges.some(([s, e]) => i >= s && i < e));
}

/**
 * A pipeline body with every Atomic Ops section removed (heading to the next level-2 heading).
 * A shipped node shows its current state; the ledger it shipped with is history, and git keeps it.
 */
export function withoutAtomicOps(body: string, type: NodeType): string {
  const lines = body.split(/\r?\n/);
  const ranges = atomicOpsRanges(lines, type);
  if (ranges.length === 0) return body;
  return withoutRanges(lines, ranges).join(detectEol(body));
}

const FRESH_OPS_BEFORE = ["decisions", "rules", "attachments"];

/**
 * A pipeline body with one `## Atomic Ops` section of unticked defaults: it takes the place of the
 * first existing Atomic Ops (or Foundation Checklist) section and any further one is dropped; with
 * none it goes before the first of Decisions, Rules, or Attachments, else at the end. A revision
 * starts its own ledger, so it can never ship on the ticks of the release before it.
 */
export function withFreshAtomicOps(body: string, type: NodeType): string {
  const ops = defaultAtomicOps(type);
  if (ops.length === 0) return body;
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);
  const section = ["## Atomic Ops", "", ...ops, ""];
  const ranges = atomicOpsRanges(lines, type);
  if (ranges.length > 0) {
    const at = ranges[0][0];
    const rest = withoutRanges(lines, ranges);
    return [...rest.slice(0, at), ...section, ...rest.slice(at)].join(eol);
  }
  const before = levelTwoHeadings(lines).find((h) => FRESH_OPS_BEFORE.includes(h.name.toLowerCase()));
  if (!before) {
    return `${body.replace(/\s+$/, "")}${eol}${eol}${section.join(eol)}`;
  }
  return [...lines.slice(0, before.index), ...section, ...lines.slice(before.index)].join(eol);
}

/**
 * Removes the live file's Atomic Ops of a node shipped in place (first ship, or init on a project
 * from a release that kept shipped ledgers). Returns whether the file changed.
 */
export function stripLiveAtomicOps(node: Pick<MindPlanNode, "id" | "type">): boolean {
  return rewriteLiveBody(node, (body) => withoutAtomicOps(body, node.type));
}

/**
 * Gives the live file a fresh list of unticked default Atomic Ops: a node taken back before ship
 * (`force_unship`) needs a ledger again for its next ship. Returns whether the file changed.
 */
export function freshLiveAtomicOps(node: Pick<MindPlanNode, "id" | "type">): boolean {
  return rewriteLiveBody(node, (body) => withFreshAtomicOps(body, node.type));
}

function rewriteLiveBody(node: Pick<MindPlanNode, "id" | "type">, edit: (body: string) => string): boolean {
  const split = splitContext(readMarkdown(node, "current"));
  if (!split) return false;
  const body = edit(split.body);
  if (body === split.body) return false;
  writeMarkdown(node, `${split.frontmatter}${split.separator}${body}`, "current");
  return true;
}

/** One exact replacement: `find` must match once unless `all`. */
export type ReplaceSpec = { find: string; with: string; all?: boolean };

/** Most entries one replace list takes. */
export const MAX_REPLACE_ENTRIES = 50;

/**
 * Apply one replacement, or a list of them in order to one in-memory body: each entry sees the
 * text the earlier ones left. All or none: every failing entry is named by its position counted
 * from 1 (the rest are tried on the body without it), and the call Blocks with nothing written.
 * `guard` checks each entry's `with` first (owned headings).
 */
export function replaceEachInBody(
  body: string,
  replace: ReplaceSpec | ReplaceSpec[],
  guard?: (text: string, what: string) => void
): string {
  if (!Array.isArray(replace)) {
    guard?.(replace.with, "replace.with");
    return replaceTextInBody(body, replace.find, replace.with, replace.all);
  }
  if (replace.length === 0) throw new Error("Blocked: replace is an empty list; pass at least one { find, with }.");
  if (replace.length > MAX_REPLACE_ENTRIES) {
    throw new Error(`Blocked: replace takes at most ${MAX_REPLACE_ENTRIES} entries per call; got ${replace.length}.`);
  }
  const failures: string[] = [];
  let text = body;
  replace.forEach((entry, i) => {
    try {
      guard?.(entry.with, "replace.with");
      text = replaceTextInBody(text, entry.find, entry.with, entry.all);
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).replace(/^Blocked: /, "").replace(/^replace\./, "");
      failures.push(`replace entry ${i + 1} of ${replace.length}: ${message}`);
    }
  });
  if (failures.length > 0) throw new Error(`Blocked: nothing was written. ${failures.join(" ")}`);
  return text;
}

/** Replaces one exact occurrence of `find` in the body; Blocked on zero or ambiguous matches. */
export function replaceTextInBody(
  body: string,
  find: string,
  replacement: string,
  all = false
): string {
  if (!find) throw new Error("Blocked: replace.find must be non-empty.");
  const eol = detectEol(body);
  const normalizedFind = find.replace(/\r?\n/g, eol);
  const normalizedWith = replacement.replace(/\r?\n/g, eol);
  const parts = body.split(normalizedFind);
  const count = parts.length - 1;
  if (count === 0) {
    throw new Error(`Blocked: replace.find text not found in territory body: "${find.slice(0, 80)}".`);
  }
  if (count > 1 && !all) {
    throw new Error(
      `Blocked: replace.find matches ${count} places in territory body; make it unique or pass all: true.`
    );
  }
  return parts.join(normalizedWith);
}

/**
 * Default patch target: when a shipped Foundation/Interaction/Interface has `<id>.next.mdx`, patches go to next.
 * Otherwise current. Explicit `slot` overrides.
 */
export function resolveTerritorySlot(
  node: MindPlanNode,
  explicit?: TerritorySlot
): TerritorySlot {
  if (explicit) {
    if (explicit === "next" && !node.next) {
      throw new Error(
        `Blocked: node "${node.id}" has no open revision (a leftover mirror file is not a revision; call open_next first).`
      );
    }
    return explicit;
  }
  if (
    node.next &&
    isPipelineNodeType(node.type) &&
    (node.state === "stable" || node.state === "unstable")
  ) {
    return "next";
  }
  return "current";
}

export type { CheckboxToggle, NewChecklistItem } from "./checklist.js";

/**
 * Toggle checklist items by id or exact text (`toggleChecklistItems`): every box the Completion
 * Check counts matches. Returns the new body and the lines as written.
 */
export function toggleCheckboxesInBody(
  body: string,
  toggles: CheckboxToggle[]
): { body: string; toggled: string[] } {
  return toggleChecklistItems(body, toggles);
}

function patchTerritoryScalars(
  frontmatter: string,
  scalars: { title?: string; description?: string; role?: FoundationRole },
  updated_at: string
): string {
  let patched = frontmatter;
  if (scalars.title !== undefined) {
    patched = patched.replace(/^title:.*$/m, () => `title: ${JSON.stringify(scalars.title)}`);
  }
  if (scalars.description !== undefined) {
    patched = patched.replace(
      /^description:.*$/m,
      () => `description: ${JSON.stringify(scalars.description)}`
    );
  }
  if (scalars.role !== undefined) {
    if (/^role:/m.test(patched)) {
      patched = patched.replace(/^role:.*$/m, `role: ${scalars.role}`);
    } else {
      patched = patched.replace(/^(type:.*)$/m, `$1\nrole: ${scalars.role}`);
    }
  }
  return patched.replace(/^updated_at:.*$/m, `updated_at: ${updated_at}`);
}

/**
 * Patches territory-owned content (body and title/description scalars).
 * Server-owned frontmatter fields (except updated_at on territory edits) are never modified here.
 */
export function patchNodeTerritory(
  node: MindPlanNode,
  input: PatchNodeTerritoryInput
): {
  patched_fields: string[];
  slot: TerritorySlot;
  readinessReset: boolean;
  toggled?: string[];
} {
  const slot = resolveTerritorySlot(node, input.slot);
  const raw = readMarkdown(node, slot);
  const split = splitContext(raw);
  if (!split) {
    throw new Error(`Blocked: ${slot} file for "${node.id}" has no YAML frontmatter.`);
  }

  const patched_fields: string[] = [];
  const now = new Date().toISOString();
  let { frontmatter, separator, body } = split;
  // The Rules and Decisions sections have their own writers; body edits and checkbox toggles
  // never see or drop them.
  const { body: bodyWithoutRules, rules: existingRules } = splitNodeRules(body);
  const { body: bodyWithoutOwned, section: existingDecisions } = splitNodeDecisions(bodyWithoutRules);
  body = bodyWithoutOwned;

  if (input.title !== undefined) {
    frontmatter = patchTerritoryScalars(frontmatter, { title: input.title }, now);
    patched_fields.push("title");
  }
  if (input.description !== undefined) {
    frontmatter = patchTerritoryScalars(frontmatter, { description: input.description }, now);
    patched_fields.push("description");
  }
  if (input.role !== undefined) {
    frontmatter = patchTerritoryScalars(frontmatter, { role: input.role }, now);
    patched_fields.push("role");
  }
  if (input.body !== undefined) {
    if (hasNodeRulesHeading(input.body)) {
      throw new Error(
        `Blocked: body contains a "${NODE_RULES_HEADING}" heading. ` +
          `Node rules are written only by patch_node_territory({ rules }); remove the section from the body.`
      );
    }
    if (hasNodeDecisionsHeading(input.body)) {
      throw new Error(
        `Blocked: body contains a "${NODE_DECISIONS_HEADING}" heading. ` +
          `Decisions are written only by record_decision; remove the section from the body.`
      );
    }
    // Keep the file's own line endings so a rewritten body does not mix LF into CRLF territory.
    const eol = detectEol(raw);
    // writeMarkdown puts one blank line above it, whatever blank lines the new body starts with.
    body = input.body.replace(/\r?\n/g, eol);
    patched_fields.push("body");
    frontmatter = frontmatter.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  }
  if (input.section !== undefined) {
    if (normalizeHeadingName(input.section.heading).toLowerCase() === "rules") {
      throw new Error(
        `Blocked: "${NODE_RULES_HEADING}" is written only by patch_node_territory({ rules }); it cannot be patched as a section.`
      );
    }
    if (hasNodeRulesHeading(input.section.text)) {
      throw new Error(
        `Blocked: section text contains a "${NODE_RULES_HEADING}" heading. Node rules are written only by patch_node_territory({ rules }).`
      );
    }
    if (normalizeHeadingName(input.section.heading).toLowerCase() === "decisions") {
      throw new Error(
        `Blocked: "${NODE_DECISIONS_HEADING}" is written only by record_decision; it cannot be patched as a section.`
      );
    }
    if (hasNodeDecisionsHeading(input.section.text)) {
      throw new Error(
        `Blocked: section text contains a "${NODE_DECISIONS_HEADING}" heading. Decisions are written only by record_decision.`
      );
    }
    body = replaceSectionInBody(body, input.section.heading, input.section.text);
    patched_fields.push("section");
    frontmatter = frontmatter.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  }
  if (input.replace !== undefined) {
    body = replaceEachInBody(body, input.replace, (text, what) => {
      if (hasNodeRulesHeading(text)) {
        throw new Error(
          `Blocked: ${what} contains a "${NODE_RULES_HEADING}" heading. Node rules are written only by patch_node_territory({ rules }).`
        );
      }
      if (hasNodeDecisionsHeading(text)) {
        throw new Error(
          `Blocked: ${what} contains a "${NODE_DECISIONS_HEADING}" heading. Decisions are written only by record_decision.`
        );
      }
    });
    patched_fields.push("replace");
    frontmatter = frontmatter.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  }
  let toggled: string[] | undefined;
  if (input.add_checklist_items?.length) {
    body = appendChecklistItems(body, input.add_checklist_items).body;
    patched_fields.push("add_checklist_items");
    frontmatter = frontmatter.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  }
  if (input.toggle_checkboxes?.length) {
    const result = toggleCheckboxesInBody(body, input.toggle_checkboxes);
    body = result.body;
    toggled = result.toggled;
    patched_fields.push("toggle_checkboxes");
    frontmatter = frontmatter.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  }
  if (input.change !== undefined || input.change_ref !== undefined) {
    frontmatter = applyChangeScalars(frontmatter, input);
    if (input.change !== undefined) patched_fields.push("change");
    if (input.change_ref !== undefined) patched_fields.push("change_ref");
  }

  if (patched_fields.length === 0) {
    throw new Error(
      "Blocked: patch_node_territory requires at least one of title, description, role, body, section, replace, add_checklist_items, toggle_checkboxes, change, or change_ref."
    );
  }

  input.checkBody?.(bodyWithoutOwned, body);

  // The in-memory node takes the new values only once nothing above can Block.
  const target = slot === "next" && node.next ? node.next : node;
  if (input.role !== undefined) target.role = input.role;
  if (input.change !== undefined || input.change_ref !== undefined) assignChange(target, input);

  writeMarkdown(
    node,
    `${frontmatter}${separator}${joinNodeRules(joinNodeDecisions(body, existingDecisions), existingRules)}`,
    slot
  );
  // Change ids are grouping metadata, and a tick on an existing item is evidence of work done;
  // every other field is the contract readiness was judged on.
  const contractWrite = patched_fields.some((f) => f !== "change" && f !== "change_ref" && f !== "toggle_checkboxes");
  const readinessReset = contractWrite && demoteReadySlot(node, slot);
  return {
    patched_fields,
    slot,
    readinessReset,
    ...(toggled ? { toggled } : {}),
  };
}

/**
 * A contract write (territory text, claims, edges) to a slot in `ready` sends that slot back to
 * `draft`: readiness was judged against the contract before the write. Every store writer of
 * contract calls this after writing. Returns true when it demoted the slot.
 */
export function demoteReadySlot(node: MindPlanNode, slot: TerritorySlot): boolean {
  if (!isPipelineNodeType(node.type)) return false;
  const now = new Date().toISOString();
  if (slot === "next") {
    if (!node.next || node.next.state !== "ready") return false;
    node.next.state = "draft";
    node.next.updated_at = now;
    patchFrontmatter({ id: node.id, type: node.type, state: "draft", updated_at: now }, "next");
    return true;
  }
  if (node.next || node.shipped_at || node.state !== "ready") return false;
  node.state = "draft";
  node.updated_at = now;
  patchFrontmatter(node);
  return true;
}

/** Validates change scalars: "" clears; a change id is a slug; a ref is one line. */
export function validateChangeInput(input: { change?: string; change_ref?: string }): void {
  if (input.change !== undefined && input.change !== "" && !CHANGE_ID_PATTERN.test(input.change)) {
    throw new Error(
      `Blocked: change id "${input.change}" must be a slug (lowercase letters, digits, "-" or "_").`
    );
  }
  if (input.change_ref !== undefined && /[\r\n]/.test(input.change_ref)) {
    throw new Error("Blocked: change_ref must be one line (a branch name or PR URL).");
  }
}

/** Sets or removes `change` / `change_ref` lines in a `---` fenced frontmatter block. */
function applyChangeScalars(
  frontmatter: string,
  input: { change?: string; change_ref?: string }
): string {
  validateChangeInput(input);
  const nl = detectEol(frontmatter);
  let out = frontmatter;
  for (const key of ["change", "change_ref"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    const line = new RegExp(`^${key}:.*$`, "m");
    if (value === "") {
      out = out.replace(new RegExp(`\\r?\\n${key}:.*$`, "m"), "");
    } else if (line.test(out)) {
      out = out.replace(line, () => `${key}: ${JSON.stringify(value)}`);
    } else {
      out = out.replace(/(\r?\n---)$/, (_m, fenceEnd: string) => `${nl}${key}: ${JSON.stringify(value)}${fenceEnd}`);
    }
  }
  return out;
}

function assignChange(
  target: { change?: string; change_ref?: string },
  input: { change?: string; change_ref?: string }
): void {
  if (input.change !== undefined) {
    if (input.change) target.change = input.change;
    else delete target.change;
  }
  if (input.change_ref !== undefined) {
    if (input.change_ref) target.change_ref = input.change_ref;
    else delete target.change_ref;
  }
}

/**
 * Set or clear (empty string) the change id and ref on one slot's frontmatter.
 * Grouping metadata: never touches state or `updated_at`.
 */
export function writeChangeFrontmatter(
  node: MindPlanNode,
  input: { change?: string; change_ref?: string },
  slot: TerritorySlot = "current"
): void {
  if (input.change === undefined && input.change_ref === undefined) return;
  if (slot === "next" && !node.next) {
    throw new Error(`Blocked: node "${node.id}" has no open revision to carry a change id.`);
  }
  const { file, raw, fence } = requireMutableFrontmatter(node, slot);
  const patched = applyChangeScalars(fence, input);
  if (patched !== fence) writeTerritoryFile(file, raw.replace(fence, () => patched));
  assignChange(slot === "next" && node.next ? node.next : node, input);
}

/** What a ship writes over the live file: the shipping revision's scalars, lists, and body. */
export type PromotedLive = {
  title: string;
  description: string;
  role?: FoundationRole;
  edges: Partial<Record<RevisionEdgeType, string[]>>;
  implements: string[];
  tests: string[];
  aliases: string[];
  /** The new live body without its `## Rules` section (live's rules are joined back). */
  body: string;
  /** Line endings of the written file. */
  eol: string;
  /** Text between the closing frontmatter fence and the body. */
  separator: string;
};

/**
 * Rewrites the live file of a shipping node from `p` with production state: keeps live's rules,
 * strips the checklist, drops `attributed`, and updates `node` to match. Shared by
 * `promoteNextSlot` and `shipRevision`; attachments and the revision's files are the caller's.
 */
export function writePromotedLive(
  node: MindPlanNode,
  productionState: string,
  shippedAt: string,
  p: PromotedLive
): void {
  const { title, description, role } = p;
  const belongs_to = p.edges.belongs_to ?? [];
  const depends_on = p.edges.depends_on ?? [];
  const exposes = p.edges.exposes ?? [];
  const leads_to = p.edges.leads_to ?? [];
  const mounts = p.edges.mounts ?? [];
  const implementsList = p.implements;
  const testsList = p.tests;
  const aliasesList = p.aliases;
  const frontmatterLines = [
    "---",
    `id: ${node.id}`,
    `type: ${node.type}`,
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `state: ${productionState}`,
    `shipped_at: ${shippedAt}`,
    `created_at: ${node.created_at}`,
    `updated_at: ${shippedAt}`,
  ];
  if (belongs_to.length > 0) {
    frontmatterLines.push("belongs_to:");
    for (const id of belongs_to) frontmatterLines.push(`  - ${id}`);
  }
  if (depends_on.length > 0) {
    frontmatterLines.push("depends_on:");
    for (const id of depends_on) frontmatterLines.push(`  - ${id}`);
  }
  if (exposes.length > 0) {
    frontmatterLines.push("exposes:");
    for (const id of exposes) frontmatterLines.push(`  - ${id}`);
  }
  if (leads_to.length > 0) {
    frontmatterLines.push("leads_to:");
    for (const id of leads_to) frontmatterLines.push(`  - ${id}`);
  }
  if (mounts.length > 0) {
    frontmatterLines.push("mounts:");
    for (const id of mounts) frontmatterLines.push(`  - ${id}`);
  }
  if (implementsList.length > 0) {
    frontmatterLines.push("implements:");
    for (const entry of implementsList) frontmatterLines.push(`  - ${entry}`);
  }
  if (testsList.length > 0) {
    frontmatterLines.push("tests:");
    for (const entry of testsList) frontmatterLines.push(`  - ${entry}`);
  }
  if (aliasesList.length > 0) {
    frontmatterLines.push("aliases:");
    for (const a of aliasesList) frontmatterLines.push(`  - ${JSON.stringify(a)}`);
  }
  if (role) {
    frontmatterLines.push(`role: ${role}`);
  }
  frontmatterLines.push("---");

  const liveRules = readNodeRules(node, "current");
  // A shipped node keeps no Atomic Ops: the ledger was for this ship, and git keeps it.
  const promotedBody = joinNodeRules(withoutAtomicOps(p.body, node.type), liveRules);
  writeMarkdown(node, `${frontmatterLines.join(p.eol)}${p.separator}${promotedBody}`, "current");

  node.title = title;
  node.description = description;
  node.state = productionState as MindPlanNode["state"];
  node.shipped_at = shippedAt;
  node.updated_at = shippedAt;
  if (belongs_to.length > 0) node.belongs_to = [...belongs_to];
  else delete node.belongs_to;
  if (depends_on.length > 0) node.depends_on = [...depends_on];
  else delete node.depends_on;
  if (exposes.length > 0) node.exposes = [...exposes];
  else delete node.exposes;
  if (leads_to.length > 0) node.leads_to = [...leads_to];
  else delete node.leads_to;
  if (mounts.length > 0) node.mounts = [...mounts];
  else delete node.mounts;
  if (implementsList.length > 0) node.implements = [...implementsList];
  else delete node.implements;
  if (testsList.length > 0) node.tests = [...testsList];
  else delete node.tests;
  if (aliasesList.length > 0) node.aliases = [...aliasesList];
  else delete node.aliases;
  if (role) node.role = role;
  else delete node.role;
  delete node.attributed;
}

/**
 * Replace the `attributed:` list on the slot that holds the revision (removed when empty). A
 * changed list is a contract write: it sends a `ready` slot back to `draft`.
 */
export function writeAttributedFrontmatter(
  node: MindPlanNode,
  files: string[],
  slot: TerritorySlot
): FrontmatterWrite & { changed: boolean } {
  const { file, raw, fence } = requireMutableFrontmatter(node, slot);
  const patched = replaceNamedListInFence(fence, "attributed", files);
  const target = slot === "next" && node.next ? node.next : node;
  if (files.length > 0) target.attributed = [...files];
  else delete target.attributed;
  if (patched === fence) return { readinessReset: false, changed: false };
  writeTerritoryFile(file, raw.replace(fence, () => patched));
  return { readinessReset: demoteReadySlot(node, slot), changed: true };
}

/** Remove the live `attributed:` list (first ship: the files are now just part of their owner's folder). */
export function clearAttributed(node: MindPlanNode): boolean {
  const { file, raw, fence } = requireMutableFrontmatter(node, "current");
  const patched = replaceNamedListInFence(fence, "attributed", []);
  delete node.attributed;
  if (patched === fence) return false;
  writeTerritoryFile(file, raw.replace(fence, () => patched));
  return true;
}

/**
 * Write (replace) the `implements` list on current or next frontmatter.
 * Updates the in-memory node accordingly. Used by set_implementation_files and init migration.
 * Only a changed list sends a `ready` slot back to `draft`; an identical list does not.
 */
export function writeImplementsFrontmatter(
  node: MindPlanNode,
  files: string[],
  slot: TerritorySlot = "current"
): FrontmatterWrite {
  const normalized = normalizeClaimList(files);
  const { file, raw, fence, inner: rawInner } = requireMutableFrontmatter(node, slot);
  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    throw new Error(
      `Blocked: ${slot} file for "${node.id}" has unreadable YAML frontmatter; cannot set implements.`
    );
  }
  const now = new Date().toISOString();
  const unchanged = normalizeClaimList(parsed.implements).join("\n") === normalized.join("\n");
  let inner = stripListFieldLines(rawInner);
  inner = inner.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  const edgeLines = formatEdgeFieldLines(parsed.arrays);
  const implLines = formatImplementsLines(normalized);
  // A file written before migration level 5 may still carry `added_claims`: it goes on rewrite.
  inner = stripNamedListLines(inner, "added_claims");
  const extras = [edgeLines, implLines].filter(Boolean).join("\n");
  const rebuiltInner = extras ? `${inner}\n${extras}` : inner;
  const rebuilt = `---\n${rebuiltInner}\n---`;
  writeTerritoryFile(file, raw.replace(fence, () => rebuilt));

  if (slot === "next") {
    if (!node.next) {
      throw new Error(`Blocked: node "${node.id}" has no ${territorySlotFilename(node, "next")}.`);
    }
    node.next.implements = normalized.length > 0 ? normalized : undefined;
    node.next.updated_at = now;
  } else {
    if (normalized.length > 0) node.implements = normalized;
    else delete node.implements;
    node.updated_at = now;
  }
  return { readinessReset: !unchanged && demoteReadySlot(node, slot) };
}

/**
 * Write (replace) a node's live linked `tests` list: the only writer. Evidence, not contract: state, `updated_at`, and readiness are
 * untouched. An empty list removes the field. Returns the paths written and whether live changed.
 */
export function writeTestsFrontmatter(
  node: MindPlanNode,
  entries: string[]
): { paths: string[]; changed: boolean } {
  if (!isPipelineNodeType(node.type)) {
    throw new Error(
      `Blocked: "${node.id}" is a ${node.type}; only a Foundation, Interaction, or Interface links tests.`
    );
  }
  if (isInactiveNode(node)) {
    throw new Error(`Blocked: "${node.id}" is ${node.state}; tests cannot be linked to a retired node.`);
  }
  const normalized = normalizeClaimList(entries, "tests");
  // Live only: an open revision holds tests as a delta of its own.
  const paths = writeLiveNamedList(node, "tests", normalized);
  if (normalized.length > 0) node.tests = normalized;
  else delete node.tests;
  return { paths, changed: paths.length > 0 };
}

/** Replaces the named list `key` in the live file's frontmatter; returns the path when it changed. */
function writeLiveNamedList(node: MindPlanNode, key: "tests" | "aliases", list: string[]): string[] {
  const { file, raw, fence } = requireMutableFrontmatter(node, "current");
  const patched = replaceNamedListInFence(fence, key, list);
  if (patched === fence) return [];
  writeTerritoryFile(file, raw.replace(fence, () => patched));
  return [markdownRelativePath(node, "current")];
}

/** At most this many aliases per node, each at most `MAX_ALIAS_CHARS` characters. */
export const MAX_ALIASES = 20;
export const MAX_ALIAS_CHARS = 60;

/** Trimmed, one-line, deduplicated (ignoring case) aliases; Blocked when one is too long or there are too many. */
export function normalizeAliases(id: string, entries: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of entries) {
    const alias = raw.replace(/\s+/g, " ").trim();
    if (!alias) continue;
    if (alias.length > MAX_ALIAS_CHARS) {
      throw new Error(`Blocked: alias "${alias.slice(0, 40)}…" is longer than ${MAX_ALIAS_CHARS} characters; aliases are search words, not descriptions.`);
    }
    const key = alias.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(alias);
  }
  if (normalized.length > MAX_ALIASES) {
    throw new Error(`Blocked: ${normalized.length} aliases for "${id}"; keep at most ${MAX_ALIASES}.`);
  }
  return normalized;
}

/**
 * Write (replace) a node's search `aliases`: the only writer. Any node type; slot-independent like
 * `tests` (written to live). Search words, not
 * contract: state, `updated_at`, and readiness are untouched. Entries are trimmed, one line each,
 * deduplicated ignoring case; an empty list removes the field.
 */
export function writeAliasesFrontmatter(
  node: MindPlanNode,
  entries: string[]
): { paths: string[]; changed: boolean; aliases: string[] } {
  if (isInactiveNode(node)) {
    throw new Error(`Blocked: "${node.id}" is ${node.state}; aliases cannot be set on a retired or closed node.`);
  }
  const normalized = normalizeAliases(node.id, entries);
  // Live only: an open revision (a `next` view) holds no copy.
  const paths = writeLiveNamedList(node, "aliases", normalized);
  if (normalized.length > 0) node.aliases = normalized;
  else delete node.aliases;
  return { paths, changed: paths.length > 0, aliases: normalized };
}

/**
 * Write Foundation `role` on current or next frontmatter (migration / create helpers).
 */
export function writeRoleFrontmatter(
  node: MindPlanNode,
  role: FoundationRole,
  slot: TerritorySlot = "current"
): void {
  const { file, raw, fence } = requireMutableFrontmatter(node, slot);
  const now = new Date().toISOString();
  let patched = fence;
  if (/^role:/m.test(patched)) {
    patched = patched.replace(/^role:.*$/m, `role: ${role}`);
  } else {
    patched = patched.replace(/^(type:.*)$/m, `$1\nrole: ${role}`);
  }
  patched = patched.replace(/^updated_at:.*$/m, `updated_at: ${now}`);
  writeTerritoryFile(file, raw.replace(fence, () => patched));
  if (slot === "next" && node.next) {
    node.next.role = role;
    node.next.updated_at = now;
  } else {
    node.role = role;
    node.updated_at = now;
  }
}
