/**
 * Graph file findings (SPEC §8.2 Graph): what a git merge of two branches that both changed the
 * graph can leave behind. Each finding is a `Blocked: Graph: …` line naming its fix. They read
 * `mindplan/` directly and never throw, so a file the loader cannot parse (conflict markers) is
 * reported, not crashed on. A revision whose live node changed reads as stale on load (SPEC §4.5).
 */

import * as fs from "fs";
import * as path from "path";
import { MINDPLAN_DIR, listNodeFolders, type NodeFolder } from "../../foundations/f-territory-store/store.js";
import {
  parseRevisionFile,
  revisionDir,
  revisionFolderNames,
} from "../../foundations/f-territory-store/revisions.js";
import { decisionFileNames, decisionsDir, parseDecisionFile } from "../../foundations/f-territory-store/decisions-store.js";
import { VERSION_RELATIVE_PATH } from "../../foundations/f-territory-store/version.js";
import { graphStatus } from "../../foundations/f-graph-migrations/status.js";
import { CACHE_DIRNAME, repoRelative, withRoot } from "../../foundations/f-source-index/root-scope.js";
import { MAP_REL, git } from "../../foundations/f-source-index/git.js";
import { UNMAPPED_REL } from "../../foundations/f-baselines/unmapped.js";
import { VIOLATIONS_REL } from "../../foundations/f-baselines/violations.js";

const PREFIX = "Blocked: Graph:";
/** Derived and machine-local folders under mindplan/: never scanned. */
const SKIPPED_DIRS = new Set([CACHE_DIRNAME, ".git", "node_modules"]);

/** Every file under `dir`, absolute, skipping derived folders. */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...walkFiles(abs));
    } else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/** 1-based line of the first git conflict block in `text` (`<<<<<<< `, `=======`, `>>>>>>> `), or 0. */
export function conflictMarkerLine(text: string): number {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<<<<<<< ")) continue;
    let separator = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === "=======") separator = true;
      else if (separator && lines[j].startsWith(">>>>>>> ")) return i + 1;
      else if (lines[j].startsWith("<<<<<<< ")) break;
    }
  }
  return 0;
}

/** A territory or decision file (`.md` / `.mdx`): the files the per-node findings parse. */
function isMarkdown(abs: string): boolean {
  return /\.mdx?$/i.test(abs);
}

/**
 * One walk of mindplan/ for the file-level findings: git conflict markers in any file, then per node
 * folder its revision files that no longer parse (the loader would throw on them) and any decision
 * id recorded in two files (live and revision decision folders). Each file is read once.
 */
function fileFailures(root: string, folders: NodeFolder[]): { markers: string[]; unreadable: string[]; duplicates: string[] } {
  const texts = new Map<string, string>();
  const markers: string[] = [];
  for (const abs of walkFiles(path.join(root, MINDPLAN_DIR))) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(abs);
    } catch {
      continue;
    }
    const text = bytes.toString("utf-8");
    if (isMarkdown(abs)) texts.set(abs, text);
    if (bytes.includes(0)) continue; // binary attachment
    const line = conflictMarkerLine(text);
    if (line > 0) {
      const rel = repoRelative(abs, root);
      // The two lists are the server's to write (SPEC §1.8): a record call rewrites them clean.
      const fix =
        rel === UNMAPPED_REL
          ? 'Rewrite it from the files as they stand with patch_project({ unmapped: "record" }), then commit.'
          : rel === VIOLATIONS_REL
            ? 'Both sides are still read. Rewrite it with set_implementation_files({ node_id, known_violations: "record" }) on a node whose files it lists, then commit.'
            : "Resolve the conflict in that file (keep one side or merge both), then commit.";
      markers.push(`${PREFIX} ${rel}:${line} holds git conflict markers. ${fix}`);
    }
  }
  const read = (file: string): string | undefined => {
    const text = texts.get(file);
    if (text !== undefined) return text;
    try {
      return fs.readFileSync(file, "utf-8");
    } catch {
      return undefined;
    }
  };

  const unreadable: string[] = [];
  const duplicates: string[] = [];
  // Decision ids are unique across the graph (SPEC §3.8): one map over every node folder.
  const byId = new Map<string, { node: string; files: string[] }>();
  for (const folder of folders) {
    const revisionDirs = revisionFolderNames(folder.abs).map((change) => revisionDir(folder.abs, change));
    for (const dir of revisionDirs) {
      const file = path.join(dir, `${folder.id}.mdx`);
      const text = read(file);
      if (text === undefined) continue;
      try {
        parseRevisionFile(text, folder.id);
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).replace(/^Blocked:\s*/, "");
        unreadable.push(
          `${PREFIX} ${repoRelative(file, root)} does not parse (${message}). Fix the file (resolve any conflict in it), then run the check again.`
        );
      }
    }
    for (const dir of [folder.abs, ...revisionDirs].map(decisionsDir)) {
      for (const name of decisionFileNames(dir)) {
        const file = path.join(dir, name);
        const text = read(file);
        let id: string | undefined;
        try {
          id = text === undefined ? undefined : parseDecisionFile(text)?.id;
        } catch {
          id = undefined;
        }
        if (id) {
          const seen = byId.get(id) ?? { node: folder.id, files: [] };
          seen.files.push(repoRelative(file, root));
          byId.set(id, seen);
        }
      }
    }
  }
  for (const [id, { node, files }] of byId) {
    if (files.length < 2) continue;
    duplicates.push(
      `${PREFIX} decision "${id}" is recorded in ${files.length} files (${files.sort().join(", ")}). ` +
        `Keep one id per decision: delete one file and record it again under a new id with record_decision({ node_id: "${node}", supersedes: "${id}", … }).`
    );
  }
  return { markers, unreadable, duplicates };
}

function duplicateIdFailures(folders: NodeFolder[]): string[] {
  const byId = new Map<string, string[]>();
  for (const f of folders) byId.set(f.id, [...(byId.get(f.id) ?? []), f.rel]);
  const out: string[] = [];
  for (const [id, rels] of [...byId].sort(([a], [b]) => a.localeCompare(b))) {
    if (rels.length < 2) continue;
    out.push(
      `${PREFIX} node id "${id}" is in ${rels.length} folders (${rels.join(", ")}). Keep one: merge what the others hold into it and delete them.`
    );
  }
  return out;
}

function mapTrackedFailures(root: string): string[] {
  const tracked = git(["ls-files", "--", MAP_REL], root);
  if (!tracked?.trim()) return []; // not tracked, or not a git checkout
  return [
    `${PREFIX} ${MAP_REL} is tracked by git, so every branch rewrites it and merges conflict on it. ` +
      `Untrack it: git rm --cached ${MAP_REL} (and list map.md in ${MINDPLAN_DIR}/.gitignore).`,
  ];
}

function versionFailures(root: string): string[] {
  if (process.env.MINDPLAN_VERSION_GATE === "off") return [];
  if (!fs.existsSync(path.join(root, ...VERSION_RELATIVE_PATH.split("/")))) {
    return [`${PREFIX} ${VERSION_RELATIVE_PATH} is missing (a merge dropped it). Call setup_project, then commit the migration on its own.`];
  }
  // graphStatus reads the scoped root: judge the checkout at `root`, not the process's own.
  const status = withRoot(root, graphStatus);
  // An unreadable stamp is an "upgrade" state too; its warning says so.
  // "upgrade" covers a behind stamp, an unreadable one, and legacy files the merge brought in:
  // the warning names which and the fix (upgrade_project), so it is reported as it stands.
  if (status.state === "upgrade") return [`${PREFIX} the graph needs setup_project: ${status.warning}`];
  // A merge brought in an upgrade from a newer mindplan-mcp: the warning names the package to install.
  if (status.state === "server-behind") return [`${PREFIX} ${VERSION_RELATIVE_PATH} is newer than this server: ${status.warning}`];
  return [];
}


/**
 * Every graph file finding for the checkout at `root`: conflict markers, unreadable revision files,
 * duplicate node and decision ids, a tracked map, and (unless `skipVersion`) a stamp a merge broke.
 * Never throws.
 */
export function graphFileFindings(root: string, options: { skipVersion?: boolean } = {}): string[] {
  const out: string[] = [];
  const guarded = (fn: () => string[]): void => {
    try {
      out.push(...fn());
    } catch (err) {
      out.push(`${PREFIX} ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  let folders: NodeFolder[] = [];
  let files = { markers: [] as string[], unreadable: [] as string[], duplicates: [] as string[] };
  guarded(() => {
    folders = listNodeFolders(root);
    files = fileFailures(root, folders);
    return files.markers;
  });
  guarded(() => duplicateIdFailures(folders));
  out.push(...files.unreadable, ...files.duplicates);
  guarded(() => mapTrackedFailures(root));
  if (!options.skipVersion) guarded(() => versionFailures(root));
  return out;
}
