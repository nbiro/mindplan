/**
 * Unmapped files (SPEC §1.8): the list of source files that were in the repository before a node
 * described them (`mindplan/unmapped.txt`). A listed file needs no owner while the base commit
 * accepts it, so the list can never let new code in. This module reads the list, says what the
 * base commit accepts, records it, and prunes it; its callers say which files have owners. Owned
 * by Foundation f-baselines.
 */

import * as fs from "fs";
import * as path from "path";
import { git } from "../f-source-index/git.js";
import { readFileRetry, writeFileRetry } from "../f-source-index/io.js";
import { resolveProjectRoot } from "../f-source-index/root-scope.js";
import { matchGlob } from "../f-source-index/universe.js";
import type { BaseCommit } from "./base.js";

/** Project-relative path of the unmapped list. */
export const UNMAPPED_REL = "mindplan/unmapped.txt";
const CONFIG_REL = "mindplan/config.json";

/** At most this many rows of a kind go into a record reply; the rest are counted. */
const ROWS_SHOWN = 20;

/**
 * The files of a source universe that a node could claim. A claim cannot reach into the planning
 * tree (SPEC §1.4), so a universe wide enough to match it (`**`) never asks for an owner there.
 */
export function claimable(universe: string[]): string[] {
  return universe.filter((f) => !f.startsWith("mindplan/"));
}

/** True for a marker line a git merge conflict leaves in a file. */
export function isConflictMarker(line: string): boolean {
  return line.startsWith("<<<<<<< ") || line.startsWith(">>>>>>> ") || line === "=======" || line.startsWith("||||||| ");
}

/** The entries of a list file: one per line, blank lines and conflict marker lines skipped. */
export function listLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/\r$/, "").trim())
    .filter((l) => l !== "" && !isConflictMarker(l));
}

function sorted(entries: Iterable<string>): string[] {
  return [...new Set(entries)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function listPath(root: string): string {
  return path.join(root, ...UNMAPPED_REL.split("/"));
}

/** The listed files, or null when the project has no list. */
export function readUnmapped(root?: string): string[] | null {
  const file = listPath(resolveProjectRoot(root));
  if (!fs.existsSync(file)) return null;
  return sorted(listLines(readFileRetry(file)));
}

/** Writes the list when its content differs; returns its path when it wrote. */
function writeUnmapped(root: string, entries: string[]): string | null {
  const file = listPath(root);
  const text = entries.length > 0 ? `${sorted(entries).join("\n")}\n` : "";
  // A checkout may hold the file with CRLF line ends: the same entries are the same content.
  if (fs.existsSync(file) && readFileRetry(file).replace(/\r\n/g, "\n") === text) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileRetry(file, text);
  return UNMAPPED_REL;
}

/** Why the base commit does not accept a file as unmapped: the branch added it, or the base had it in its universe and did not list it. */
export type UnmappedRefusal = "added" | "unlisted";

export type UnmappedView = {
  /** True when the project has a list. */
  exists: boolean;
  listed: ReadonlySet<string>;
  /** Listed, and the base commit accepts it: the file needs no owner. */
  accepts(file: string): boolean;
  /** Why the base commit would not accept `file`, or null when it would (listed or not). */
  refusal(file: string): UnmappedRefusal | null;
};

/** The source universe a config text describes; the default when there is no config or it does not parse. */
function universeOf(configText: string | null): { sources: string[]; exclude: string[] } {
  const fallback = { sources: ["src/**"], exclude: [] as string[] };
  if (configText === null) return fallback;
  try {
    const raw = JSON.parse(configText) as { sources?: unknown; exclude?: unknown };
    const strings = (v: unknown): string[] | null =>
      Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : null;
    const sources = strings(raw.sources);
    const exclude = strings(raw.exclude);
    return sources && exclude ? { sources, exclude } : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The list as the check reads it. A file is accepted when it exists at the base commit and, there,
 * it was already listed, or lay outside the source universe, or no list existed yet. With no base
 * commit (outside git) every file is accepted.
 */
export function unmappedView(base: BaseCommit, root?: string): UnmappedView {
  const cwd = resolveProjectRoot(root);
  const current = readUnmapped(cwd);
  const listed = new Set(current ?? []);
  let atBase: { list: Set<string> | null; sources: string[]; exclude: string[] } | null = null;
  const baseState = () => {
    if (atBase) return atBase;
    const texts = base.texts([UNMAPPED_REL, CONFIG_REL]);
    const listText = texts.get(UNMAPPED_REL) ?? null;
    atBase = { list: listText === null ? null : new Set(listLines(listText)), ...universeOf(texts.get(CONFIG_REL) ?? null) };
    return atBase;
  };
  const refusal = (file: string): UnmappedRefusal | null => {
    if (base.ref === null) return null;
    if (!base.has(file)) return "added";
    const { list, sources, exclude } = baseState();
    if (list === null || list.has(file)) return null;
    const inUniverse = sources.some((g) => matchGlob(g, file)) && !exclude.some((g) => matchGlob(g, file));
    return inUniverse ? "unlisted" : null;
  };
  return {
    exists: current !== null,
    listed,
    accepts: (file) => listed.has(file) && refusal(file) === null,
    refusal,
  };
}

/** The folder a file is counted under: its first `depth` path segments, or `(root)` for a root-level file. */
export function folderOf(file: string, depth: number): string {
  const dirs = file.split("/").slice(0, -1);
  return dirs.length === 0 ? "(root)" : `${dirs.slice(0, depth).join("/")}/`;
}

/** File counts per folder, the largest first, at most `ROWS_SHOWN` rows. */
export function countByFolder(files: Iterable<string>, depth: number): { folder: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const folder = folderOf(f, depth);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts]
    .map(([folder, n]) => ({ folder, files: n }))
    .sort((a, b) => b.files - a.files || (a.folder < b.folder ? -1 : 1))
    .slice(0, ROWS_SHOWN);
}

/** Every git-visible file of the project that is outside `universe`, the planning tree and the cache left out; null outside git. */
function outsideUniverse(cwd: string, universe: ReadonlySet<string>): string[] | null {
  const tracked = git(["ls-files", "-z"], cwd);
  if (tracked === null) return null;
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], cwd) ?? "";
  const out = new Set<string>();
  for (const f of `${tracked}\0${untracked}`.split("\0")) {
    if (!f || universe.has(f) || f.startsWith("mindplan/") || f.startsWith(".mindplan-cache/")) continue;
    if (!fs.existsSync(path.join(cwd, ...f.split("/")))) continue;
    out.add(f);
  }
  return [...out];
}

export type RecordUnmappedResult = {
  path: string;
  /** Files on the list after this call. */
  files: number;
  added: number;
  removed: number;
  by_folder: { folder: string; files: number }[];
  /** Files with no owner that the base commit does not accept, so they stay Coverage failures. */
  needs_owner?: string[];
  needs_owner_count?: number;
  /** Top-level folders holding files the source universe leaves out. */
  outside_universe?: { folder: string; files: number }[];
  /** The list's path when this call changed its content, else null. */
  changed: string | null;
};

/**
 * Records the list (SPEC §1.8): every file of `universe` that has no shipped owner and that the
 * base commit accepts. `owned` holds the files with an owner that is shipped or being built; the
 * rest that cannot be listed come back in `needs_owner`. A project with nothing to list and no
 * list gets none.
 */
export function recordUnmapped(args: {
  base: BaseCommit;
  universe: string[];
  shippedOwned: ReadonlySet<string>;
  owned: ReadonlySet<string>;
  root?: string;
}): RecordUnmappedResult {
  const cwd = resolveProjectRoot(args.root);
  const view = unmappedView(args.base, cwd);
  const next = args.universe.filter((f) => !args.shippedOwned.has(f) && view.refusal(f) === null);
  const nextSet = new Set(next);
  const added = next.filter((f) => !view.listed.has(f)).length;
  const removed = [...view.listed].filter((f) => !nextSet.has(f)).length;
  const changed = view.exists || next.length > 0 ? writeUnmapped(cwd, next) : null;
  const needsOwner = args.universe.filter((f) => !args.owned.has(f) && !nextSet.has(f));
  const outside = outsideUniverse(cwd, new Set(args.universe));
  return {
    path: UNMAPPED_REL,
    files: next.length,
    added,
    removed,
    by_folder: countByFolder(next, 2),
    ...(needsOwner.length > 0 ? { needs_owner: needsOwner.slice(0, ROWS_SHOWN), needs_owner_count: needsOwner.length } : {}),
    ...(outside && outside.length > 0 ? { outside_universe: countByFolder(outside, 1) } : {}),
    changed,
  };
}

/**
 * After a ship: drops the listed files that gained a shipped owner or left the disk. Returns the
 * list's path when it changed, else null (also when the project has no list).
 */
export function pruneUnmapped(args: { shippedOwned: ReadonlySet<string>; root?: string }): string | null {
  const cwd = resolveProjectRoot(args.root);
  const current = readUnmapped(cwd);
  if (current === null) return null;
  const kept = current.filter((f) => !args.shippedOwned.has(f) && fs.existsSync(path.join(cwd, ...f.split("/"))));
  return writeUnmapped(cwd, kept);
}
