/**
 * The base commit (SPEC §1.8): the commit the two lists for code that predates the graph are
 * measured against, with read-only probes of what it held. It is the merge base with the branch
 * the check compares with, or the current commit when there is no such branch (then only the
 * working tree counts). Outside git, or before the first commit, there is none, and every entry of
 * both lists counts. Owned by Foundation f-baselines.
 */

import { execFileSync } from "child_process";
import { claimCoversPath } from "../f-source-index/claims.js";
import { loadProjectConfig } from "../f-source-index/config.js";
import { git, repoPrefix, resolveCheckBase, type CheckBase } from "../f-source-index/git.js";
import { resolveProjectRoot, rootKey } from "../f-source-index/root-scope.js";

export type BaseCommit = {
  /** The commit the lists are measured against, or null when there is none (outside git, no commit yet). */
  readonly ref: string | null;
  /** The branch the check compares with, for messages (`main`); empty outside git. */
  readonly label: string;
  /**
   * True when the base commit is a merge base with another branch. False when it is the current
   * commit itself (no branch to compare with: only the working tree counts) or there is none.
   */
  readonly merged: boolean;
  /** True when `file` (project-relative, POSIX) exists at the base commit. False when there is none. */
  has(file: string): boolean;
  /** True when a node that had shipped by the base commit claimed `file` there. False when there is none. */
  owned(file: string): boolean;
  /** The content of `files` at the base commit (null: not there), read in one git call and kept. */
  texts(files: string[]): Map<string, string | null>;
};

/** Git output can be large in a repository with tens of thousands of files. */
const MAX_GIT_OUTPUT = 1024 * 1024 * 1024;

function failed(what: string, err: unknown): Error {
  const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
  return new Error(`Blocked: could not read the base commit (${what}): ${detail}`);
}

/** A commit's file list never changes: the few last ones are kept across calls, by root and commit. */
const TREE_CACHE_MAX = 4;
const treeCache = new Map<string, Set<string>>();

function treeFiles(cwd: string, sha: string): Set<string> {
  const key = `${rootKey(cwd)}\0${sha}`;
  const hit = treeCache.get(key);
  if (hit) return hit;
  let out: string;
  try {
    // Run in the project root, ls-tree lists that folder's files only, relative to it.
    out = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: MAX_GIT_OUTPUT,
    });
  } catch (err) {
    // Never cached: a listing that failed must not read as "the base commit had no files".
    throw failed("git ls-tree", err);
  }
  const files = new Set(out.split("\0").filter(Boolean));
  if (treeCache.size >= TREE_CACHE_MAX) treeCache.delete(treeCache.keys().next().value!);
  treeCache.set(key, files);
  return files;
}

/**
 * The content of each `sha:path` blob through one `git cat-file --batch`. A path the commit does
 * not hold, or one that is not a file there, reads as null. A git failure throws: a list that could
 * not be read must not read as "the base commit had no list".
 */
function readBlobs(cwd: string, sha: string, files: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>(files.map((f) => [f, null]));
  const asked = files.filter((f) => !/[\r\n]/.test(f));
  if (asked.length === 0) return out;
  const prefix = repoPrefix(cwd) ?? "";
  let buffer: Buffer;
  try {
    buffer = execFileSync("git", ["cat-file", "--batch"], {
      cwd,
      input: asked.map((f) => `${sha}:${prefix}${f}\n`).join(""),
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: MAX_GIT_OUTPUT,
    });
  } catch (err) {
    throw failed("git cat-file", err);
  }
  let at = 0;
  for (const file of asked) {
    const eol = buffer.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = buffer.subarray(at, eol).toString("utf-8");
    at = eol + 1;
    const found = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!found) continue; // "<name> missing" (or ambiguous): one line, no content
    const size = Number(found[2]);
    if (found[1] === "blob") out.set(file, buffer.subarray(at, at + size).toString("utf-8"));
    at += size + 1;
  }
  return out;
}

/** A node file of a type that owns code: `mindplan/<type folder>/<id>/<id>.mdx`. */
const NODE_FILE = /^mindplan\/(?:foundations|interactions|interfaces)\/([^/]+)\/\1\.mdx$/;

/** The claim entries of the nodes that had shipped (and were not retired), read from the texts of their node files. */
function shippedClaims(nodeFiles: Iterable<string | null>): string[] {
  const out: string[] = [];
  for (const text of nodeFiles) {
    const frontmatter = text === null ? undefined : /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
    if (!frontmatter || !/^shipped_at:/m.test(frontmatter)) continue;
    if (/^state:\s*["']?(?:cancelled|deprecated)["']?\s*$/m.test(frontmatter)) continue;
    const block = /^implements:[ \t]*\r?\n((?:[ \t]+-[^\n]*(?:\r?\n|$))+)/m.exec(frontmatter)?.[1] ?? "";
    for (const line of block.split(/\r?\n/)) {
      const entry = /^[ \t]+-[ \t]*(.*?)[ \t]*$/.exec(line)?.[1];
      if (entry) out.push(entry.replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  return out;
}

/** The branch a call with no base compares with: the config's `base` branches, else the default branch. */
function defaultCheckBase(cwd: string): CheckBase | null {
  let configured: string[] | undefined;
  try {
    configured = loadProjectConfig(cwd).base;
  } catch {
    configured = undefined;
  }
  try {
    return resolveCheckBase(cwd, undefined, configured);
  } catch {
    return null;
  }
}

function makeBase(cwd: string, branchOf: () => CheckBase | null): BaseCommit {
  let found: { ref: string | null; label: string; merged: boolean } | null = null;
  const resolved = (): { ref: string | null; label: string; merged: boolean } => {
    if (found) return found;
    const branch = branchOf();
    if (!branch) return (found = { ref: null, label: "", merged: false });
    // No commit yet means nothing to measure against.
    const sha = git(["rev-parse", "--verify", "--quiet", `${branch.mergeBase ?? "HEAD"}^{commit}`], cwd)?.trim();
    return (found = { ref: sha || null, label: branch.label, merged: Boolean(sha) && branch.mergeBase !== null });
  };
  const read = new Map<string, string | null>();
  let claims: string[] | null = null;
  return {
    get ref() {
      return resolved().ref;
    },
    get label() {
      return resolved().label;
    },
    get merged() {
      return resolved().merged;
    },
    has(file) {
      const { ref } = resolved();
      return ref !== null && treeFiles(cwd, ref).has(file);
    },
    owned(file) {
      const { ref } = resolved();
      if (ref === null) return false;
      if (!claims) {
        const nodeFiles = [...treeFiles(cwd, ref)].filter((f) => NODE_FILE.test(f));
        claims = shippedClaims(readBlobs(cwd, ref, nodeFiles).values());
      }
      return claims.some((claim) => claimCoversPath(claim, file));
    },
    texts(files) {
      const { ref } = resolved();
      const missing = [...new Set(files)].filter((f) => !read.has(f));
      if (missing.length > 0) {
        const blobs = ref === null ? new Map(missing.map((f) => [f, null] as const)) : readBlobs(cwd, ref, missing);
        for (const [f, text] of blobs) read.set(f, text);
      }
      return new Map(files.map((f) => [f, read.get(f) ?? null]));
    },
  };
}

/**
 * The default base commit of each root for the current synchronous call. One status walk runs
 * its gates many times; resolving the base branch costs several git processes, and what a commit
 * held never changes, so one instance serves the call (as claim expansions do).
 */
let defaultBases: Map<string, BaseCommit> | null = null;

/**
 * The base commit of the checkout at `root`. `base` is the branch the check resolved (SPEC §8.3);
 * left out, it is resolved the way the check does with no `base` argument; null means there is no
 * git checkout. Nothing asks git until `ref`, `label`, `merged`, `has`, `owned`, or `texts` is
 * first used, so a project with no list and no violation pays nothing.
 */
export function baseCommit(root?: string, base?: CheckBase | null): BaseCommit {
  const cwd = resolveProjectRoot(root);
  if (base !== undefined) return makeBase(cwd, () => base);
  if (!defaultBases) {
    defaultBases = new Map();
    setImmediate(() => {
      defaultBases = null;
    });
  }
  const key = rootKey(cwd);
  let hit = defaultBases.get(key);
  if (!hit) defaultBases.set(key, (hit = makeBase(cwd, () => defaultCheckBase(cwd))));
  return hit;
}
