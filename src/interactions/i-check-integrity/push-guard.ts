/**
 * The push guard (SPEC §11.2) — owned by i-check-integrity: a Claude Code PreToolUse answer for
 * shell commands. A command that contains `git push` runs the check against the default base; when
 * it fails, the push is denied with the `Blocked:` lines. When the check itself cannot run, the
 * push is allowed with a notice. It binds the agent; a person pushing by hand is not checked.
 */

import * as fs from "fs";
import * as path from "path";
import { runIntegrityCheck } from "./check.js";
import { failureReason } from "./stop-hook.js";

/** The shell tools whose commands the guard reads. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** `git push` as a command word, also inside a chain (`a && git push`), not inside another word. */
const GIT_PUSH = /(^|[\s;&|(`$])git(\s+-[^\s]+(\s+[^\s-][^\s]*)?)*\s+push\b/;

export const PUSH_GUARD_LEAD = "MindPlan check failed: the push is refused until these are fixed.";

/** The nearest directory at or above `start` holding `mindplan/`; null when none does. */
function graphRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, "mindplan"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function deny(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

/** A notice with no permission decision: the push goes through the user's usual permission flow. */
function notice(text: string): string {
  return JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
}

/** True when `command` runs `git push`; quoted arguments are blanked first so their text never matches. */
export function isGitPush(command: string): boolean {
  return GIT_PUSH.test(command.replace(/"[^"]*"|'[^']*'/g, '""'));
}

/** The PreToolUse answer for a shell command that pushes, or null (allow, nothing to say). */
export function pushGuardDecision(input: unknown, fallbackCwd: string = process.cwd()): string | null {
  if (!input || typeof input !== "object") return null;
  const { tool_name, tool_input, cwd } = input as { tool_name?: unknown; tool_input?: unknown; cwd?: unknown };
  if (typeof tool_name !== "string" || !SHELL_TOOLS.has(tool_name)) return null;
  const command = (tool_input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string" || !isGitPush(command)) return null;
  const root = graphRoot(typeof cwd === "string" && cwd ? cwd : fallbackCwd);
  if (!root) return null;
  try {
    const result = runIntegrityCheck({ cwd: root });
    if (result.ok) return null;
    return deny(failureReason(PUSH_GUARD_LEAD, result.failures));
  } catch (err) {
    return notice(`MindPlan could not run the check before this push (${err instanceof Error ? err.message : String(err)}).`);
  }
}
