/**
 * The Claude Code Stop hook (SPEC §11.4) — owned by i-check-integrity: a turn that changed the
 * branch does not end on a red check (`mindplan-mcp hook stop`, wired by the Claude Code plugin). It
 * looks at what the branch changed against the base (commits and working tree), so an agent that
 * commits before it stops is still checked, and sends back only the Blocked: lines, leaving out
 * Changed files, which waits for the hand-off (push guard, CI).
 */

import * as fs from "fs";
import * as path from "path";
import { changedAgainstBase, resolveCheckBase } from "../../foundations/f-source-index/git.js";
import { isInUniverse } from "../../foundations/f-source-index/universe.js";
import { resolveProjectRoot } from "../../foundations/f-source-index/root-scope.js";
import { loadProjectConfig } from "../../foundations/f-source-index/config.js";
import { runIntegrityCheck } from "./check.js";

/** At most this many Blocked: entries go into a hook's reason; the rest are counted. */
export const STOP_HOOK_MAX_FAILURES = 10;

/** The start of a Changed files failure line, which the stop hook does not send back. */
const CHANGED_FILES_PREFIX = "Blocked: Changed files:";

export const STOP_HOOK_LEAD = "MindPlan check failed: fix these before you end the turn, or tell the user why you cannot.";

export interface StopHookOutput {
  decision: "block";
  reason: string;
}

/** The lead sentence plus at most `STOP_HOOK_MAX_FAILURES` failures, then `+N more`. */
export function failureReason(lead: string, failures: string[]): string {
  const shown = failures.slice(0, STOP_HOOK_MAX_FAILURES);
  const more = failures.length - shown.length;
  return [lead, ...shown, ...(more > 0 ? [`+${more} more (run mindplan-mcp check)`] : [])].join("\n");
}

/** True when the branch changed a path in the source universe or under mindplan/ against the base. */
function branchChanged(root: string): boolean {
  let configured: string[] | undefined;
  try {
    configured = loadProjectConfig(root).base;
  } catch {
    configured = undefined;
  }
  const base = resolveCheckBase(root, undefined, configured);
  if (!base) return false;
  return changedAgainstBase(root, base).some((p) => p === "mindplan" || p.startsWith("mindplan/") || isInUniverse(p, root));
}

/**
 * The Stop answer for a hook payload: `{ decision: "block", reason }` when the branch changed files
 * and the check fails, else null (also on a second stop, outside a graph, or on its own error).
 */
export function stopHookDecision(input: unknown): StopHookOutput | null {
  if (!input || typeof input !== "object") return null;
  if ((input as { stop_hook_active?: unknown }).stop_hook_active === true) return null;
  try {
    const root = resolveProjectRoot();
    if (!fs.existsSync(path.join(root, "mindplan"))) return null;
    if (!branchChanged(root)) return null;
    const result = runIntegrityCheck({ cwd: root });
    // Recording a change is a hand-off duty (d-stop-hook-skips-changed-files): the push guard and CI hold it.
    const failures = result.failures.filter((f) => !f.startsWith(CHANGED_FILES_PREFIX));
    if (failures.length === 0) return null;
    return { decision: "block", reason: failureReason(STOP_HOOK_LEAD, failures) };
  } catch {
    return null;
  }
}
