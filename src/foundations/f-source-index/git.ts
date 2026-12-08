/**
 * Read-only git probes over the project root, and the migration/schema file matcher used by the
 * decision gate. Paths are POSIX and relative to the project root.
 */

import { execFileSync } from "child_process";
import { matchGlob } from "./universe.js";
import { resolveProjectRoot, toPosix } from "./root-scope.js";

/**
 * Project-relative path of the auto-persisted Mermaid snapshot. It is rewritten after every write,
 * so it is derived: git never tracks it and `changed_files` never lists it.
 */
export const MAP_REL = "mindplan/map.md";

/** Runs git in `cwd` and returns its stdout; throws when git fails or is missing. */
export function runGit(args: string[], cwd: string): string {
  // A repository with tens of thousands of files lists more than Node's default megabyte.
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024 * 1024 });
}

/** Runs git in `cwd`: its stdout, or null when git fails or is missing. */
export function git(args: string[], cwd: string): string | null {
  try {
    return runGit(args, cwd);
  } catch {
    return null;
  }
}

/** Paths from `-z` output: NUL-separated and never C-quoted, so non-ASCII names stay intact. */
function paths(output: string | null): string[] {
  if (!output) return [];
  return output.split("\0").filter(Boolean);
}

/**
 * Merge base of HEAD with the default branch: `main` / `origin/main`, then `master` /
 * `origin/master`. When both the local and the remote branch resolve, the newer merge base wins,
 * so a local branch that was never pulled cannot move the base back and count already-merged
 * commits as this branch's. Null outside git or when none resolves. Shared by the dirty-src check,
 * the decision gate, and the strict merge gate so all measure "this branch" from the same commit.
 */
export function defaultBaseRef(cwd: string): string | null {
  for (const branch of ["main", "master"]) {
    const bases = [`origin/${branch}`, branch]
      .map((ref) => git(["merge-base", "HEAD", ref], cwd)?.trim())
      .filter((base): base is string => !!base);
    if (bases.length === 0) continue;
    const [first, second] = bases;
    if (!second || first === second) return first;
    // `--is-ancestor` exits 0 (git returns "") when the first commit is an ancestor of the second.
    return git(["merge-base", "--is-ancestor", first, second], cwd) !== null ? second : first;
  }
  return null;
}

/**
 * Files the current branch adds: untracked files, staged additions, and files added
 * (`--diff-filter=A`) since the merge base of HEAD with the default branch (`defaultBaseRef`).
 * With no base, only untracked and staged additions. A file that already existed and was only
 * modified is not new. `null` when the root is not inside a git work tree.
 */
export function newFilesSinceBase(root?: string): Set<string> | null {
  const cwd = resolveProjectRoot(root);
  if (git(["rev-parse", "--is-inside-work-tree"], cwd)?.trim() !== "true") return null;
  const files = new Set<string>();
  // --no-renames: a file moved to a new path (git mv) is added there, not a rename to skip.
  // ls-files and --relative both report paths relative to cwd, so a project root below the
  // repository top still gets project-relative paths.
  for (const f of paths(git(["ls-files", "-z", "--others", "--exclude-standard"], cwd))) files.add(f);
  for (const f of paths(git(["diff", "-z", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "--relative"], cwd))) {
    files.add(f);
  }
  const base = defaultBaseRef(cwd);
  if (base) {
    for (const f of paths(git(["diff", "-z", "--name-only", "--no-renames", "--diff-filter=A", "--relative", `${base}...HEAD`], cwd))) {
      files.add(f);
    }
  }
  return files;
}

/**
 * Git's view of one directory of the project (the plan tree): the tree id of `<dir>` in the commit
 * the status call ran against, and the paths under it that differ from that commit in the working
 * tree or the index (untracked included), all relative to the project root. `null` when the root
 * is not in a git work tree, git fails, or git ignores a folder under `dir` or a file ending in
 * `ignoredExt` (any case): git cannot vouch for an ignored file. `tree` is null when there is no
 * such tree yet (no commit, or the directory is untracked).
 */
export type DirGitState = {
  tree: string | null;
  dirty: Set<string>;
};

const showPrefix = new Map<string, string | null>();

/** The project root's path below the repository top (`git rev-parse --show-prefix`), cached per root. */
export function repoPrefix(cwd: string): string | null {
  if (!showPrefix.has(cwd)) {
    const out = git(["rev-parse", "--is-inside-work-tree", "--show-prefix"], cwd);
    const lines = out?.split(/\r?\n/) ?? [];
    showPrefix.set(cwd, lines[0]?.trim() === "true" ? (lines[1] ?? "").trim() : null);
  }
  return showPrefix.get(cwd) ?? null;
}

/** The repository top for the project root (`git rev-parse --show-toplevel`); null outside git. */
export function repoTop(root?: string): string | null {
  return git(["rev-parse", "--show-toplevel"], resolveProjectRoot(root))?.trim() || null;
}

/** The rest of a record after its first `n` space-separated fields (porcelain v2 puts the path last). */
function afterFields(record: string, n: number): string {
  let at = 0;
  for (let i = 0; i < n; i++) {
    at = record.indexOf(" ", at) + 1;
    if (at === 0) return "";
  }
  return record.slice(at);
}

/** Fields before the path in each porcelain v2 record type (`--no-renames` rules out type `2`). */
const V2_PATH_FIELD: Record<string, number> = { "1": 8, u: 10, "?": 1, "!": 1 };

export function dirGitState(dir: string, ignoredExt: string, root?: string): DirGitState | null {
  const cwd = resolveProjectRoot(root);
  const prefix = repoPrefix(cwd);
  if (prefix === null) return null;
  // One call reports both the status and the commit it was taken against (`# branch.oid`), so a
  // commit landing between two calls cannot pair an old status with a new tree.
  const status = git(
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignored=matching", "--no-renames", "--", dir],
    cwd
  );
  if (status === null) return null;
  const dirty = new Set<string>();
  let commit: string | null = null;
  const ext = ignoredExt.toLowerCase();
  for (const record of paths(status)) {
    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length).trim();
      commit = /^[0-9a-f]+$/.test(oid) ? oid : null;
      continue;
    }
    const fields = V2_PATH_FIELD[record[0]];
    if (fields === undefined) continue;
    // Porcelain paths are relative to the repository top; the plan's paths to the project root.
    let rel = afterFields(record, fields);
    if (prefix && rel.startsWith(prefix)) rel = rel.slice(prefix.length);
    if (record[0] === "!") {
      if (rel.toLowerCase().endsWith(ext) || rel.endsWith("/")) return null;
      continue;
    }
    dirty.add(rel);
  }
  // `<commit>:<path>^{tree}` would read `^{tree}` as part of the path; ls-tree names the object type.
  const entry = commit ? (git(["ls-tree", "--full-tree", "-z", commit, "--", `${prefix}${dir}`], cwd) ?? "") : "";
  const match = /^040000 tree ([0-9a-f]+)\t/.exec(entry);
  return { tree: match ? match[1] : null, dirty };
}

/**
 * Paths (relative to `dir`) that differ between two trees of `dir`; null when git fails. Uses the
 * plumbing `diff-tree`, which ignores porcelain settings such as `diff.relative`.
 */
export function treeChanges(fromTree: string, toTree: string, root?: string): Set<string> | null {
  if (fromTree === toTree) return new Set();
  const out = git(["diff-tree", "-r", "--name-only", "-z", "--no-renames", fromTree, toTree], resolveProjectRoot(root));
  return out === null ? null : new Set(paths(out));
}

/** True when a repo-relative path is a migration or schema file under `globs`. */
export function matchesSchemaFile(filePath: string, globs: string[]): boolean {
  return globs.some((g) => matchGlob(g, filePath));
}

/** One version of a file in git: the commit, its committer date, and the file's text then. */
export type FileVersion = { commit: string; date: string; text: string };

/**
 * Every committed version of one file, oldest first (following renames): one `git log` and one
 * `git cat-file --batch`. `null` outside git; `[]` when git has never seen the path (for example a
 * file renamed but not yet committed). The caller parses the texts.
 */
export function fileHistory(relPath: string, root?: string): FileVersion[] | null {
  const cwd = resolveProjectRoot(root);
  if (git(["rev-parse", "--is-inside-work-tree"], cwd) === null) return null;
  // quotepath off: --name-only would otherwise C-quote a non-ASCII path, and cat-file would miss it.
  const log = git(
    ["-c", "core.quotepath=off", "log", "--follow", "--format=%x00%H%x09%cI", "--name-only", "--", relPath],
    cwd
  );
  if (log === null) return null;
  const commits: { commit: string; date: string; path: string }[] = [];
  for (const chunk of log.split("\0")) {
    const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const [commit, date] = lines[0].split("\t");
    commits.push({ commit, date, path: lines[lines.length - 1] });
  }
  if (commits.length === 0) return [];
  commits.reverse();
  let out: Buffer;
  try {
    out = execFileSync("git", ["cat-file", "--batch"], {
      cwd,
      input: commits.map((c) => `${c.commit}:${c.path}`).join("\n") + "\n",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  // Each object is "<sha> <type> <size>\n<content>\n", or "<name> missing\n".
  const versions: FileVersion[] = [];
  let pos = 0;
  for (const c of commits) {
    if (pos >= out.length) break;
    const eol = out.indexOf(0x0a, pos);
    if (eol < 0) break;
    const header = out.subarray(pos, eol).toString("utf-8").match(/^[0-9a-f]+ \S+ (\d+)$/);
    pos = eol + 1;
    if (!header) continue; // "<name> missing" (the name may hold spaces)
    const size = Number(header[1]);
    versions.push({ commit: c.commit, date: c.date, text: out.subarray(pos, pos + size).toString("utf-8") });
    pos += size + 1;
  }
  return versions;
}

export interface DirtySrcPaths {
  workingTree: string[];
  commits: string[];
}

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

function gitOutput(args: string[], cwd: string, required: boolean): string {
  try {
    // Trim only trailing whitespace. A leading space is the unstaged half of porcelain
    // (` D path`); trimming it corrupts the first path. A NUL-terminated (-z) list ends in NUL,
    // so its last path keeps any trailing space of its own.
    return runGit(args, cwd).replace(/\s+$/, "");
  } catch (err) {
    if (!required) return "";
    const detail =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr?: Buffer | string }).stderr ?? "").trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new GitError(
      `git ${args.join(" ")} failed${detail ? `: ${detail}` : ""}.`
    );
  }
}

/**
 * Paths of `git status --porcelain -z --no-renames`: NUL-terminated `XY <path>` records, each path
 * verbatim (no C-quoting, so a non-ASCII or quoted name reads as it is on disk).
 */
function parsePorcelainSrcPaths(porcelain: string): string[] {
  const paths: string[] = [];
  for (const record of porcelain.split("\0")) {
    if (record.length < 4) continue;
    const file = record.slice(3);
    if (file) paths.push(toPosix(file));
  }
  return paths;
}

/**
 * Working-tree dirtiness vs commits ahead of base, filtered to universe later.
 */
export function collectDirtySrcPaths(cwd: string, base?: string): DirtySrcPaths {
  const explicitBase = base !== undefined;
  const inside = gitOutput(["rev-parse", "--is-inside-work-tree"], cwd, false);
  if (inside !== "true") {
    if (explicitBase) {
      throw new GitError(`--base requires a git repository (got base "${base}").`);
    }
    return { workingTree: [], commits: [] };
  }

  // Porcelain paths are relative to the repository top and claims to the project root: limit the
  // status to the project root and strip its prefix (diff --relative does both for commits).
  // -z: paths verbatim, never C-quoted (core.quotePath would escape a non-ASCII name).
  // --no-renames: a rename is its deleted and added paths, both dirty.
  const porcelain = gitOutput(["status", "--porcelain", "-z", "--no-renames", "-uall", "--", "."], cwd, true);
  const prefix = repoPrefix(cwd) ?? "";
  const workingTree = [
    ...new Set(
      parsePorcelainSrcPaths(porcelain)
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length))
    ),
  ].sort((a, b) => a.localeCompare(b));

  const commits = new Set<string>();
  const baseRef = base ?? defaultBaseRef(cwd);
  if (baseRef) {
    const diff = gitOutput(["diff", "-z", "--name-only", "--no-renames", "--relative", `${baseRef}...HEAD`], cwd, explicitBase);
    for (const p of diff.split("\0")) {
      if (p) commits.add(toPosix(p));
    }
  } else if (explicitBase) {
    throw new GitError(`could not resolve git base "${base}".`);
  }

  return {
    workingTree,
    commits: [...commits].sort((a, b) => a.localeCompare(b)),
  };
}

/** The base the check compares with (SPEC §8.3). */
export type CheckBase = {
  /** The branch compared with, as named (`dev`, `main`), or the current branch when on a base. */
  label: string;
  /** The merge-base commit to diff from; null when only the working tree counts. */
  mergeBase: string | null;
};

/** The newer of a branch's local and `origin/` copies that has a merge base with HEAD, as that merge base. */
function mergeBaseWith(cwd: string, branch: string): string | null {
  const refs = branch.startsWith("origin/") ? [branch] : [`origin/${branch}`, branch];
  const bases = refs.map((ref) => git(["merge-base", "HEAD", ref], cwd)?.trim()).filter((b): b is string => !!b);
  if (bases.length === 0) return null;
  const [first, second] = bases;
  if (!second || first === second) return first;
  return git(["merge-base", "--is-ancestor", first, second], cwd) !== null ? second : first;
}

/**
 * The branch the check compares with: `explicit` when given; else, of `configured` (the config's
 * `base` list), the branch whose merge base with HEAD is the most recent, a tie going to the first
 * listed, the current branch skipped; else the repository's default branch. On a base branch itself
 * with nothing else to compare with, only the working tree counts. Null outside git.
 */
export function resolveCheckBase(cwd: string, explicit?: string, configured?: string[]): CheckBase | null {
  if (git(["rev-parse", "--is-inside-work-tree"], cwd)?.trim() !== "true") return null;
  const current = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)?.trim() ?? "";
  if (explicit) {
    const mb = mergeBaseWith(cwd, explicit) ?? git(["rev-parse", "--verify", explicit], cwd)?.trim() ?? null;
    if (!mb) throw new Error(`Blocked: could not resolve git base "${explicit}".`);
    return { label: explicit, mergeBase: mb };
  }
  const candidates = configured?.length ? configured : ["main", "master"];
  let best: { label: string; mergeBase: string; time: number } | null = null;
  for (const branch of candidates) {
    if (branch === current || branch === `origin/${current}`) continue;
    const mb = mergeBaseWith(cwd, branch);
    if (!mb) continue;
    const time = Number(git(["log", "-1", "--format=%ct", mb], cwd)?.trim() ?? "0");
    // Closer means descending from the other merge base; commit time (whole seconds, often
    // equal) only decides between merge bases on separate lines of history.
    const closer = (): boolean => {
      if (!best) return true;
      if (mb === best.mergeBase) return false;
      if (git(["merge-base", "--is-ancestor", best.mergeBase, mb], cwd) !== null) return true;
      if (git(["merge-base", "--is-ancestor", mb, best.mergeBase], cwd) !== null) return false;
      return time > best.time;
    };
    if (closer()) best = { label: branch, mergeBase: mb, time };
    if (!configured?.length) break;
  }
  // A base branch with another base to compare with is checked against it; with none, the working tree.
  if (best) return { label: best.label, mergeBase: best.mergeBase };
  return { label: current || "HEAD", mergeBase: null };
}

/**
 * Paths changed against `base` (commits since the merge base plus the working tree), project-relative.
 * Before the first commit there is no commit to diff from: only the working tree counts.
 */
export function changedAgainstBase(cwd: string, base: CheckBase): string[] {
  const born = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd) !== null;
  const dirty = collectDirtySrcPaths(cwd, base.mergeBase ?? (born ? "HEAD" : undefined));
  return [...new Set([...dirty.commits, ...dirty.workingTree])].sort((a, b) => a.localeCompare(b));
}

/** A file's text at `ref`, or null when it did not exist there. */
export function fileAt(cwd: string, ref: string, rel: string): string | null {
  const prefix = repoPrefix(cwd) ?? "";
  return git(["show", `${ref}:${prefix}${rel}`], cwd);
}
