/**
 * Graph status and the version gate (SPEC §1.3) — compares mindplan/version.json with the server's
 * migration level and graph format, and Blocks every gated tool (and the check) until the graph is
 * set up or migrated. Owned by Foundation f-graph-migrations.
 */

import * as fs from "fs";
import { GRAPH_VERSION } from "../f-domain-model/types.js";
import { listNodeFolders, mindplanRoot, projectRoot } from "../f-territory-store/store.js";
import { VERSION_RELATIVE_PATH, packageVersion, readProjectVersion, writeProjectVersion } from "../f-territory-store/version.js";
import { MIGRATION_FROM, MIGRATION_LEVEL } from "./migrations.js";

export type GraphState = "setup" | "upgrade" | "server-behind" | "current";

export type GraphStatus = {
  state: GraphState;
  /** The stamp's migration level (0 when missing or unreadable). */
  level: number;
  /** The level this server migrates to. */
  required: number;
  /** One sentence naming the fix; absent when current. */
  warning?: string;
  /** True when `setup_project` can migrate this graph (level `MIGRATION_FROM` or above). */
  migratable?: boolean;
};

/** Writes the stamp for a graph at this server's level and returns its repo-relative path. */
export function stampGraph(): string {
  return writeProjectVersion({ package: packageVersion(), graph: GRAPH_VERSION, migrations: MIGRATION_LEVEL });
}

function graphIsEmpty(): boolean {
  try {
    return listNodeFolders(projectRoot()).length === 0;
  } catch {
    return false;
  }
}

/** Where this project's graph stands against the running server. Never throws. */
export function graphStatus(): GraphStatus {
  const required = MIGRATION_LEVEL;
  const setup: GraphStatus = {
    state: "setup",
    level: 0,
    required,
    warning: "This project has no MindPlan graph (mindplan/). Call setup_project to create it, then follow the guide it returns.",
  };
  if (!fs.existsSync(mindplanRoot())) return setup;
  let stamp: ReturnType<typeof readProjectVersion>;
  try {
    stamp = readProjectVersion();
  } catch {
    stamp = "invalid";
  }
  if (stamp === null && graphIsEmpty()) return setup;
  if (stamp !== null && stamp !== "invalid" && (stamp.graph > GRAPH_VERSION || stamp.migrations > required)) {
    return {
      state: "server-behind",
      level: stamp.migrations,
      required,
      warning:
        `This graph was migrated by mindplan-mcp ${stamp.package} (migration level ${stamp.migrations}), newer than this server ` +
        `${packageVersion()} (level ${required}). Install mindplan-mcp@${stamp.package} before using the graph.`,
    };
  }
  const level = stamp !== null && stamp !== "invalid" ? stamp.migrations : 0;
  if (stamp === null || stamp === "invalid" || stamp.graph < GRAPH_VERSION || level < required) {
    const why =
      stamp === null
        ? `${VERSION_RELATIVE_PATH} is missing`
        : stamp === "invalid"
          ? `${VERSION_RELATIVE_PATH} is unreadable`
          : `the graph is at migration level ${level}`;
    if (stamp !== null && stamp !== "invalid" && level >= MIGRATION_FROM) {
      return {
        state: "upgrade",
        level,
        required,
        migratable: true,
        warning: `This graph needs a migration: ${why}, and mindplan-mcp ${packageVersion()} needs level ${required}. Call setup_project, then commit the migration on its own.`,
      };
    }
    return {
      state: "upgrade",
      level,
      required,
      migratable: false,
      warning:
        `This graph predates this release: ${why}. Run mindplan-mcp 0.27 once (its upgrade_project brings the graph to level ${MIGRATION_FROM}), ` +
        `commit, then call setup_project with this release.`,
    };
  }
  return { state: "current", level, required };
}

/** Throws `Blocked: Version — …` unless the graph is current. Off with MINDPLAN_VERSION_GATE=off. */
export function versionGate(): void {
  if (process.env.MINDPLAN_VERSION_GATE === "off") return;
  const status = graphStatus();
  if (status.state !== "current") throw new Error(`Blocked: Version — ${status.warning}`);
}
