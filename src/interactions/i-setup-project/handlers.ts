/**
 * Set up the project — owned by i-setup-project (SPEC §9.4): setup_project creates the graph a repo
 * does not have yet (tree, default config, empty brief, a .gitignore for the derived map.md, stamp),
 * or migrates a graph from the previous release (`migrateToLevel5`), writes the optional check
 * workflow on request, and returns the pointer text and the setup guide. It writes nothing else
 * outside mindplan/ unless asked: `install_hook` merges the Claude Code hooks into
 * .claude/settings.json (f-agent-hook).
 */

import * as fs from "fs";
import * as path from "path";
import { blocked } from "../../foundations/f-compiler-rules/rules.js";
import { writeFileRetry } from "../../foundations/f-source-index/io.js";
import { ignoreMapLine, migrateToLevel5, writeDefaultConfig, type MigrationReport } from "../../foundations/f-graph-migrations/migrations.js";
import { graphStatus, stampGraph } from "../../foundations/f-graph-migrations/status.js";
import { changedSince, snapshotTree } from "../../foundations/f-graph-migrations/tree.js";
import { PROJECT_FILENAME } from "../../foundations/f-territory-store/project.js";
import { ensureDirectories, mindplanRoot, projectRoot } from "../../foundations/f-territory-store/store.js";
import { packageRoot, packageVersion } from "../../foundations/f-territory-store/version.js";
import { installMergeGateWorkflow } from "./workflow.js";
import { hookReply } from "../../foundations/f-agent-hook/hook.js";

export type SetupCi = "github";

function readTemplate(...segments: string[]): string {
  const file = path.join(packageRoot(), "templates", ...segments);
  if (!fs.existsSync(file)) {
    throw blocked(`setup_project could not find templates/${segments.join("/")}. Reinstall mindplan-mcp.`);
  }
  return fs.readFileSync(file, "utf-8").replace(/\r\n/g, "\n");
}

/** At most this many node ids are shown for one migration step; the rest are counted. */
const MIGRATION_IDS_SHOWN = 10;

/** Above this many changed files under mindplan/, `changed_files` lists the folder once with its count. */
const CHANGED_FILES_LISTED = 30;

type StepSummary = { count: number; first: string[] };

/**
 * The migration steps as `{ count, first }`, empty steps dropped, so the reply stays readable on a
 * graph with hundreds of nodes (git status shows every file).
 */
function summarizeMigrations(report: Omit<MigrationReport, "leftovers">): Record<string, StepSummary | boolean> {
  const out: Record<string, StepSummary | boolean> = {};
  for (const [step, value] of Object.entries(report)) {
    if (Array.isArray(value)) {
      if (value.length) out[step] = { count: value.length, first: value.slice(0, MIGRATION_IDS_SHOWN) };
    } else if (value) {
      out[step] = value;
    }
  }
  return out;
}

/** Many changed files under mindplan/ collapse to one `mindplan/` entry; the count goes to the reply. */
function collapseChangedFiles(files: string[]): { changed_files: string[]; mindplan_files_changed?: number } {
  const inTree = files.filter((f) => f.startsWith("mindplan/"));
  if (inTree.length <= CHANGED_FILES_LISTED) return { changed_files: files };
  return { changed_files: ["mindplan/", ...files.filter((f) => !f.startsWith("mindplan/"))], mindplan_files_changed: inTree.length };
}

export function setupProject(args: { ci?: SetupCi; install_hook?: boolean } = {}): Record<string, unknown> {
  const status = graphStatus();
  if (status.state === "server-behind" || (status.state === "upgrade" && !status.migratable)) {
    throw blocked(`setup_project: ${status.warning}`);
  }
  const before = snapshotTree();
  const created = status.state === "setup";
  ensureDirectories();
  writeDefaultConfig();
  let migrated:
    | { from_level: number; to_level: number; migrations: Record<string, StepSummary | boolean>; leftovers: string[] }
    | undefined;
  if (status.state === "upgrade") {
    const { leftovers, ...migrations } = migrateToLevel5();
    migrated = { from_level: status.level, to_level: status.required, migrations: summarizeMigrations(migrations), leftovers };
  }
  const brief = path.join(mindplanRoot(), PROJECT_FILENAME);
  if (!fs.existsSync(brief)) {
    writeFileRetry(brief, readTemplate("agent", "project.md"));
  }
  // map.md is derived (rewritten after every write): a new graph starts with git ignoring it.
  ignoreMapLine();
  if (created || migrated) stampGraph();
  const changed_files = changedSince(before);
  const ci = args.ci === "github" ? installMergeGateWorkflow(packageRoot(), packageVersion()) : undefined;
  if (ci?.installed) changed_files.push(ci.path);
  const hook = hookReply(projectRoot(), args.install_hook);
  changed_files.push(...hook.changed_files);
  return {
    created,
    ...(migrated ? { migrated } : {}),
    ...collapseChangedFiles(changed_files),
    ...(ci ? { ci } : {}),
    ...(hook.hook ? { hook: hook.hook } : {}),
    pointer: readTemplate("agent", "agents-stub.md"),
    guide: readTemplate("agent", "setup-guide.md"),
  };
}
